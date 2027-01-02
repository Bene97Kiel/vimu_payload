import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import type { PayloadRequest, TaskConfig } from 'payload'

import { providerUserOfValuable } from '../access/scans'
import { checkGlb, glbTriangles, type FileProblem } from '../lib/glb'
import { incomingKey } from '../lib/scanUploads'
import { PRIVATE_BUCKET, PUBLIC_BUCKET, storeClient } from '../lib/storage'
import { ulid } from '../lib/ulid'

/** The queue the worker container runs (scan-storage-spec §3.1, §3.5). */
export const SCANS_QUEUE = 'scans'

/** Steps shown in the Scan panel while the job runs, in order. */
export const GAME_ASSET_STEPS = ['download', 'validate', 'copy', 'preview', 'poster', 'switch'] as const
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
const NO_TRIANGLES: FileProblem = {
  message: 'The GLB has no triangles, so there is nothing to show.',
  hint: 'Export the Scan with its textured mesh as .glb. Points, lines and empty scenes cannot be shown.',
}

const statusOf = (error: unknown) => (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode

/** A problem with the upload itself, not with our side: no retry, the upload is deleted. */
class UploadProblem extends Error {
  constructor(readonly problem: FileProblem) {
    super(problem.message)
  }
}

/** This job's upload is no longer the Scan's pending one: a newer upload won, or the Scan is gone. */
class Superseded extends Error {}

const EMPTY_PENDING = {
  uploadId: null,
  rendition: null,
  state: null,
  step: null,
  startedAt: null,
  warnings: [],
  problems: [],
}

/** An object in one of the two buckets. */
type StoredFile = { bucket: string; key: string }

const deleteFile = ({ bucket, key }: StoredFile) =>
  storeClient().send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))

const putFile = async ({ bucket, key }: StoredFile, file: string, contentType: string) =>
  storeClient().send(
    new PutObjectCommand({ Bucket: bucket, Key: key, Body: await readFile(file), ContentType: contentType }),
  )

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

/** Shows the step in the panel, and stops the job if a newer upload has taken its place. */
const setStep = async (req: PayloadRequest, input: Input, step: Step) => {
  if (!(await setPending(req, input, { step }))) throw new Superseded()
}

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
 * The app shows a Valuable only once its Scan has a live Preview and Poster
 * (scan-storage-spec §3.3; the geo filter itself is #35). Written to the model
 * directly like the switch, so no validation of the rest of the Valuable can
 * stop it, and only when it isn't set yet.
 */
const markScanReady = (req: PayloadRequest, valuableId: string) =>
  req.payload.db.collections.valuables.updateOne(
    { _id: valuableId, scanReady: { $ne: true } },
    { $set: { scanReady: true, updatedAt: new Date() } },
  )

type LiveRenditions = {
  gameAsset?: { key?: string | null } | null
  preview?: { key?: string | null } | null
  poster?: { key?: string | null } | null
  valuable: unknown
}

/** The files of the revision a switch replaced. */
const filesOf = ({ gameAsset, preview, poster }: LiveRenditions): StoredFile[] =>
  [
    { bucket: PRIVATE_BUCKET, key: gameAsset?.key },
    { bucket: PUBLIC_BUCKET, key: preview?.key },
    { bucket: PUBLIC_BUCKET, key: poster?.key },
  ].filter((file): file is StoredFile => Boolean(file.key))

/**
 * Makes an uploaded Game asset live with its Preview and Poster
 * (scan-storage-spec §3.5 steps 1–7): download to the worker's temp disk while
 * hashing, check it is a GLB with triangles, copy it to
 * `vimu-private/scans/<scanId>/game-asset-<revId>.glb`, build the Preview and
 * render the Poster into `vimu-public/scans/<scanId>/`, switch all three live
 * in one update, give the Provider a Grant the first time, set the Valuable's
 * `scanReady`, and delete the incoming file and the previous revision.
 */
export const processGameAsset = async (req: PayloadRequest, input: Input): Promise<Result> => {
  const incoming: StoredFile = { bucket: PRIVATE_BUCKET, key: incomingKey(input.uploadId) }

  if (!(await setPending(req, input, { state: 'processing', step: 'download', startedAt: new Date() }))) {
    // A newer upload won, or the Scan is gone: this file will never be used.
    await deleteFile(incoming)
    return 'superseded'
  }

  const dir = await mkdtemp(path.join(tmpdir(), 'vimu-scan-'))
  // Files this job stored that are not live yet: deleted unless the switch makes them live.
  const unswitched: StoredFile[] = []
  const discardUnswitched = () => Promise.all(unswitched.splice(0).map(deleteFile))
  try {
    const file = path.join(dir, 'game-asset.glb')
    const { size, sha256, etag } = await download(incoming.key, file)

    await setStep(req, input, 'validate')
    const problem = await checkGlb(file)
    if (problem) throw new UploadProblem(problem)
    const triangles = await glbTriangles(file)
    if (triangles === 0) throw new UploadProblem(NO_TRIANGLES)

    // One revision id for the three files that go live together.
    const revId = ulid()
    const gameAsset: StoredFile = { bucket: PRIVATE_BUCKET, key: `scans/${input.scanId}/game-asset-${revId}.glb` }
    const preview: StoredFile = { bucket: PUBLIC_BUCKET, key: `scans/${input.scanId}/preview-${revId}.glb` }
    const poster: StoredFile = { bucket: PUBLIC_BUCKET, key: `scans/${input.scanId}/poster-${revId}.jpg` }

    await setStep(req, input, 'copy')
    await storeClient()
      .send(
        new CopyObjectCommand({
          Bucket: gameAsset.bucket,
          Key: gameAsset.key,
          CopySource: `${incoming.bucket}/${incoming.key}`,
          // Refuses the copy if the file changed since it was hashed (the link can be reused for 15 min).
          CopySourceIfMatch: etag,
          ContentType: 'model/gltf-binary',
          MetadataDirective: 'REPLACE',
        }),
      )
      .catch((error) => {
        throw statusOf(error) === 412 ? new UploadProblem(FILE_CHANGED) : error
      })
    unswitched.push(gameAsset)

    // Loaded here, not at the top: Payload's own server loads this file through its config, but only the worker runs it.
    const [{ generatePreview }, { renderPoster }] = await Promise.all([
      import('../lib/preview'),
      import('../lib/poster'),
    ])

    await setStep(req, input, 'preview')
    const previewFile = path.join(dir, 'preview.glb')
    const previewStats = await generatePreview({
      gameAsset: file,
      output: previewFile,
      sourceTriangles: triangles,
      workDir: dir,
    })
    await putFile(preview, previewFile, 'model/gltf-binary')
    unswitched.push(preview)

    await setStep(req, input, 'poster')
    const posterFile = path.join(dir, 'poster.jpg')
    await renderPoster({ preview: previewFile, output: posterFile })
    await putFile(poster, posterFile, 'image/jpeg')
    unswitched.push(poster)

    await setStep(req, input, 'switch')
    const previous = await scanModel(req)
      .findOneAndUpdate(
        pendingFilter(input),
        {
          $set: {
            gameAsset: { key: gameAsset.key, size, sha256, triangles },
            preview: {
              key: preview.key,
              size: previewStats.size,
              triangles: previewStats.triangles,
              replacedByAdmin: false,
            },
            poster: { key: poster.key },
            pending: EMPTY_PENDING,
            updatedAt: new Date(),
          },
        },
        { returnDocument: 'before', projection: { gameAsset: 1, preview: 1, poster: 1, valuable: 1 } },
      )
      .lean<LiveRenditions>()
    if (!previous) throw new Superseded()
    unswitched.length = 0

    const valuableId = String(previous.valuable)
    if (!previous.gameAsset?.key) await grantToProvider(req, valuableId)
    await markScanReady(req, valuableId)

    await Promise.all([incoming, ...filesOf(previous)].map(deleteFile))
    req.payload.logger.info(
      `Scan ${input.scanId} is live: Game asset ${triangles} triangles, Preview ${previewStats.triangles} triangles and ${previewStats.size} bytes.`,
    )
    return 'live'
  } catch (error) {
    if (error instanceof Superseded) {
      // A newer upload was committed while this one was processed: nothing of this one goes live.
      await Promise.all([discardUnswitched(), deleteFile(incoming)])
      return 'superseded'
    }
    if (error instanceof UploadProblem) {
      // The live version stays; the upload is deleted and not retried.
      await fail(req, input, error.problem)
      await Promise.all([discardUnswitched(), deleteFile(incoming)])
      return 'failed'
    }
    // Our problem (store, database, gltfpack, Chromium, crash): keep the incoming file for a re-run (#36).
    await discardUnswitched().catch(() => {})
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
