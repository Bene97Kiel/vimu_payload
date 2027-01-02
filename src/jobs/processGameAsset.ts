import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3'
import type { PayloadRequest, TaskConfig } from 'payload'

import { providerUserOfValuable } from '../access/scans'
import { checkGlb, type FileProblem } from '../lib/glb'
import { incomingKey } from '../lib/scanUploads'
import { PRIVATE_BUCKET, storeClient } from '../lib/storage'
import { ulid } from '../lib/ulid'

/** The queue the worker container runs (scan-storage-spec §3.1, §3.5). */
export const SCANS_QUEUE = 'scans'

/** Steps shown in the Scan panel while the job runs, in order. */
export const GAME_ASSET_STEPS = ['download', 'validate', 'copy', 'switch'] as const
type Step = (typeof GAME_ASSET_STEPS)[number]

type Input = { scanId: string; uploadId: string }
type Result = 'live' | 'failed' | 'superseded'

const OUR_PROBLEM: FileProblem = {
  message: 'Processing failed on our side; an admin will look at it.',
  hint: '',
}
const FILE_GONE: FileProblem = {
  message: 'The uploaded file is no longer there.',
  hint: 'Upload the file again.',
}
const FILE_CHANGED: FileProblem = {
  message: 'The file was uploaded again while it was being processed.',
  hint: 'Upload the file again and wait until it shows as queued.',
}

const statusOf = (error: unknown) => (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode

/** A problem with the upload itself, not with our side: no retry, the upload is deleted. */
class UploadProblem extends Error {
  constructor(readonly problem: FileProblem) {
    super(problem.message)
  }
}

const EMPTY_PENDING = {
  uploadId: null,
  rendition: null,
  state: null,
  step: null,
  startedAt: null,
  warnings: [],
  problems: [],
}

const deleteObject = (key: string) =>
  storeClient().send(new DeleteObjectCommand({ Bucket: PRIVATE_BUCKET, Key: key }))

/**
 * Writes to the Scan only while `uploadId` is still its pending upload. These
 * go to the mongoose model directly, because Payload's update can't make a
 * write conditional: a newer commit may replace the pending upload at any time,
 * and then this job's writes must not touch it.
 */
const scanModel = (req: PayloadRequest) => req.payload.db.collections.scans
const pendingFilter = ({ scanId, uploadId }: Input) => ({ _id: scanId, 'pending.uploadId': uploadId })

const setPending = async (req: PayloadRequest, input: Input, fields: Record<string, unknown>) => {
  const set = Object.fromEntries(Object.entries(fields).map(([key, value]) => [`pending.${key}`, value]))
  const result = await scanModel(req).updateOne(pendingFilter(input), { $set: { ...set, updatedAt: new Date() } })
  return result.matchedCount > 0
}

const setStep = (req: PayloadRequest, input: Input, step: Step) => setPending(req, input, { step })

const fail = (req: PayloadRequest, input: Input, problem: FileProblem) =>
  setPending(req, input, {
    state: 'failed',
    step: null,
    // Payload gives each array row a string id; mirror that for this direct write.
    problems: [{ id: randomBytes(12).toString('hex'), ...problem }],
  })

/** Downloads the incoming file to `file`, returning its size, SHA-256 and ETag. */
const download = async (key: string, file: string) => {
  const object = await storeClient()
    .send(new GetObjectCommand({ Bucket: PRIVATE_BUCKET, Key: key }))
    .catch((error) => {
      throw statusOf(error) === 404 ? new UploadProblem(FILE_GONE) : error
    })
  const hash = createHash('sha256')
  let size = 0
  await pipeline(
    object.Body as Readable,
    async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        hash.update(chunk)
        size += chunk.length
        yield chunk
      }
    },
    createWriteStream(file),
  )
  return { size, sha256: hash.digest('hex'), etag: object.ETag }
}

/**
 * The Provider owns their own Valuable through a Grant (ADR 0003): created when
 * the Scan first goes live, once per user and Valuable.
 */
const grantToProvider = async (req: PayloadRequest, valuableId: string) => {
  const userId = await providerUserOfValuable(req, valuableId)
  if (!userId) {
    req.payload.logger.warn(`No Grant for Valuable ${valuableId}: its Provider has no user.`)
    return
  }
  const existing = await req.payload.count({
    collection: 'user-valuables',
    where: {
      user: { equals: userId },
      valuable: { equals: valuableId },
      origin: { equals: 'granted' },
    },
    overrideAccess: true,
  })
  if (existing.totalDocs > 0) return
  await req.payload.create({
    collection: 'user-valuables',
    data: { user: userId, valuable: valuableId, origin: 'granted', price: 0, paymentStatus: 'Completed' },
    depth: 0,
    overrideAccess: true,
  })
}

/**
 * Makes an uploaded Game asset live (scan-storage-spec §3.5 steps 1–3, 6–7):
 * download to the worker's temp disk while hashing, check it is a GLB, copy it
 * to `scans/<scanId>/game-asset-<revId>.glb`, switch the Scan in one update,
 * give the Provider a Grant the first time, and delete the incoming file and
 * the previous revision. Preview and Poster come later (#34).
 */
export const processGameAsset = async (req: PayloadRequest, input: Input): Promise<Result> => {
  const incoming = incomingKey(input.uploadId)

  if (!(await setPending(req, input, { state: 'processing', step: 'download', startedAt: new Date() }))) {
    // A newer upload won, or the Scan is gone: this file will never be used.
    await deleteObject(incoming)
    return 'superseded'
  }

  const dir = await mkdtemp(path.join(tmpdir(), 'vimu-scan-'))
  let unswitchedKey: string | undefined
  try {
    const file = path.join(dir, 'game-asset.glb')
    const { size, sha256, etag } = await download(incoming, file)

    await setStep(req, input, 'validate')
    const problem = await checkGlb(file)
    if (problem) throw new UploadProblem(problem)

    await setStep(req, input, 'copy')
    const key = `scans/${input.scanId}/game-asset-${ulid()}.glb`
    await storeClient()
      .send(
        new CopyObjectCommand({
          Bucket: PRIVATE_BUCKET,
          Key: key,
          CopySource: `${PRIVATE_BUCKET}/${incoming}`,
          // Refuses the copy if the file changed since it was hashed (the link can be reused for 15 min).
          CopySourceIfMatch: etag,
          ContentType: 'model/gltf-binary',
          MetadataDirective: 'REPLACE',
        }),
      )
      .catch((error) => {
        throw statusOf(error) === 412 ? new UploadProblem(FILE_CHANGED) : error
      })
    unswitchedKey = key

    await setStep(req, input, 'switch')
    const previous = await scanModel(req)
      .findOneAndUpdate(
        pendingFilter(input),
        { $set: { gameAsset: { key, size, sha256 }, pending: EMPTY_PENDING, updatedAt: new Date() } },
        { returnDocument: 'before', projection: { gameAsset: 1, valuable: 1 } },
      )
      .lean<{ gameAsset?: { key?: string | null }; valuable: unknown }>()
    if (!previous) {
      // A newer upload was committed while this one was processed.
      await Promise.all([deleteObject(key), deleteObject(incoming)])
      return 'superseded'
    }
    unswitchedKey = undefined

    const previousKey = previous.gameAsset?.key
    if (!previousKey) await grantToProvider(req, String(previous.valuable))

    await Promise.all([deleteObject(incoming), previousKey ? deleteObject(previousKey) : undefined])
    return 'live'
  } catch (error) {
    if (error instanceof UploadProblem) {
      // The live version stays; the upload is deleted and not retried.
      await fail(req, input, error.problem)
      await deleteObject(incoming)
      return 'failed'
    }
    // Our problem (store, database, crash): keep the incoming file for a re-run (#36).
    if (unswitchedKey) await deleteObject(unswitchedKey).catch(() => {})
    await fail(req, input, OUR_PROBLEM).catch(() => {})
    throw error
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** The Game asset job on the `scans` queue: one at a time per Scan. */
export const processGameAssetTask: TaskConfig<{ input: Input; output: { result: Result } }> = {
  slug: 'processGameAsset',
  label: 'Make a Game asset live',
  inputSchema: [
    { name: 'scanId', type: 'text', required: true },
    { name: 'uploadId', type: 'text', required: true },
  ],
  outputSchema: [{ name: 'result', type: 'text', required: true }],
  concurrency: { key: ({ input }) => `scan:${input.scanId}`, exclusive: true },
  // Automatic retries for our problems come with #36.
  retries: 0,
  handler: async ({ input, req }) => ({ output: { result: await processGameAsset(req, input) } }),
}
