import { getPayload, handleEndpoints, Payload } from 'payload'
import config from '@/payload.config'
import type { Provider, Scan, User, Valuable } from '@/payload-types'
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { checkGlb } from '@/lib/glb'
import { incomingKey } from '@/lib/scanUploads'
import { PRIVATE_BUCKET, storeClient } from '@/lib/storage'
import { testGlb } from '../helpers/glb'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Needs the store: `docker compose up -d garage garage-init caddy` (ARCHITECTURE.md §4.1).
// Runs the worker's jobs in-process, scoped to this file's Scan.

let payload: Payload
let token: string
let providerUser: User
let providerDoc: Provider
let valuable: Valuable
let scanId: string
let categoryId: string
let mediaId: string
const incomingKeys: string[] = []

const EMAIL = 'scan-processing-provider@test.local'
const PASSWORD = 'test1234'
const TITLE = 'Scan processing test valuable'
const GAME_ASSET_KEY = /^scans\/[0-9a-f]{24}\/game-asset-[0-9A-HJKMNP-TV-Z]{26}\.glb$/

const post = async (route: string, body: unknown) => {
  const response = await handleEndpoints({
    config,
    path: `/api/scans${route}`,
    request: new Request(`http://localhost:3000/api/scans${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `JWT ${token}` },
      body: JSON.stringify(body),
    }),
  })
  return response.json()
}

/** Signs, PUTs and commits a file the way the Scan panel does. Returns the upload id. */
const uploadAndCommit = async (bytes: Buffer): Promise<string> => {
  const link = await post('/upload-url', {
    valuableId: valuable.id,
    rendition: 'game-asset',
    filename: 'statue.glb',
    size: bytes.length,
  })
  scanId = link.scanId
  incomingKeys.push(incomingKey(link.uploadId))
  const put = await fetch(link.url, { method: 'PUT', body: bytes })
  expect(put.status).toBe(200)
  const committed = await post('/commit', { uploadId: link.uploadId })
  expect(committed.pending.state).toBe('queued')
  return link.uploadId
}

const jobsOfScan = () =>
  payload.find({
    collection: 'payload-jobs',
    where: { concurrencyKey: { equals: `scan:${scanId}` } },
    depth: 0,
    pagination: false,
    sort: 'createdAt',
  })

const uploadIdOf = (job: { input?: unknown }) => (job.input as { uploadId: string }).uploadId

/** What the worker does on each tick, limited to this file's Scan. */
const runWorker = () =>
  payload.jobs.run({ queue: 'scans', where: { concurrencyKey: { equals: `scan:${scanId}` } }, silent: true })

const getScan = () => payload.findByID({ collection: 'scans', id: scanId, depth: 0 }) as Promise<Scan>

const exists = async (key: string) => {
  try {
    await storeClient().send(new HeadObjectCommand({ Bucket: PRIVATE_BUCKET, Key: key }))
    return true
  } catch (error) {
    if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return false
    throw error
  }
}

const readObject = async (key: string) => {
  const object = await storeClient().send(new GetObjectCommand({ Bucket: PRIVATE_BUCKET, Key: key }))
  return Buffer.from(await object.Body!.transformToByteArray())
}

const grantsOfProvider = () =>
  payload.find({
    collection: 'user-valuables',
    where: { user: { equals: providerUser.id }, valuable: { equals: valuable.id } },
    depth: 0,
  })

async function cleanup() {
  const valuables = await payload.find({
    collection: 'valuables',
    where: { title: { equals: TITLE } },
    depth: 0,
    pagination: false,
  })
  const valuableIds = valuables.docs.map((doc) => doc.id)
  if (valuableIds.length > 0) {
    const scans = await payload.find({
      collection: 'scans',
      where: { valuable: { in: valuableIds } },
      depth: 0,
      pagination: false,
    })
    for (const scan of scans.docs) {
      const listed = await storeClient().send(
        new ListObjectsV2Command({ Bucket: PRIVATE_BUCKET, Prefix: `scans/${scan.id}/` }),
      )
      for (const object of listed.Contents ?? []) {
        await storeClient().send(new DeleteObjectCommand({ Bucket: PRIVATE_BUCKET, Key: object.Key! }))
      }
      await payload.delete({ collection: 'payload-jobs', where: { concurrencyKey: { equals: `scan:${scan.id}` } } })
    }
    await payload.delete({ collection: 'user-valuables', where: { valuable: { in: valuableIds } } })
    await payload.delete({ collection: 'scans', where: { valuable: { in: valuableIds } } })
    await payload.delete({ collection: 'valuables', where: { id: { in: valuableIds } } })
  }
  const users = await payload.find({ collection: 'users', where: { email: { equals: EMAIL } }, depth: 0 })
  for (const user of users.docs) {
    await payload.delete({ collection: 'sites', where: { 'provider.user': { equals: user.id } } })
    await payload.delete({ collection: 'providers', where: { user: { equals: user.id } } })
    await payload.delete({ collection: 'users', id: user.id })
  }
}

describe('Game asset job', () => {
  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    await cleanup()

    providerUser = await payload.create({
      collection: 'users',
      data: { email: EMAIL, password: PASSWORD, name: 'Job', surname: 'Test', role: 'provider', _verified: true },
      disableVerificationEmail: true,
    })
    token = (await payload.login({ collection: 'users', data: { email: EMAIL, password: PASSWORD } })).token!
    providerDoc = await payload.create({
      collection: 'providers',
      data: { name: 'Job Test Provider', user: providerUser.id },
    })
    const media = await payload.create({
      collection: 'media',
      data: { alt: 'scan processing test icon' },
      file: { data: Buffer.from('test'), mimetype: 'text/plain', name: 'scan-processing-icon.txt', size: 4 },
    })
    mediaId = media.id
    categoryId = (await payload.create({ collection: 'categories', data: { name: 'Job Test Category', icon: media.id } })).id
    const site = await payload.create({
      collection: 'sites',
      data: {
        title: 'Job Test Site',
        provider: providerDoc.id,
        time: '9-5',
        location: [10, 50],
        address: 'Test Address',
        isAvailable: true,
      },
    })
    valuable = await payload.create({
      collection: 'valuables',
      data: {
        site: site.id,
        publisher: providerUser.id,
        provider: providerDoc.id,
        type: 'Artefact',
        subtype: 'SCULPTURE',
        title: TITLE,
        category: categoryId,
        data: { title: TITLE },
        location: [10, 50],
        price: 25,
      },
    })
  })

  afterAll(async () => {
    await Promise.allSettled(
      incomingKeys.map((key) => storeClient().send(new DeleteObjectCommand({ Bucket: PRIVATE_BUCKET, Key: key }))),
    )
    await cleanup()
    await payload.delete({ collection: 'categories', id: categoryId })
    await payload.delete({ collection: 'media', id: mediaId })
  })

  let firstKey: string

  it('queues one job on the scans queue when an upload is committed', async () => {
    const uploadId = await uploadAndCommit(testGlb(4096, 1))

    const jobs = await jobsOfScan()
    expect(jobs.docs).toHaveLength(1)
    expect(jobs.docs[0]).toMatchObject({
      queue: 'scans',
      taskSlug: 'processGameAsset',
      input: { scanId, uploadId },
    })
  })

  it('makes a GLB live with its key, size and SHA-256, and deletes the incoming file', async () => {
    const glb = testGlb(4096, 1)
    const [job] = (await jobsOfScan()).docs

    await runWorker()

    const scan = await getScan()
    expect(scan.gameAsset?.key).toMatch(GAME_ASSET_KEY)
    expect(scan.gameAsset?.key).toContain(`scans/${scanId}/`)
    expect(scan.gameAsset?.size).toBe(glb.length)
    expect(scan.gameAsset?.sha256).toBe(createHash('sha256').update(glb).digest('hex'))
    expect(scan.pending?.state ?? null).toBeNull()
    expect(scan.pending?.uploadId ?? null).toBeNull()
    expect((await readObject(scan.gameAsset!.key!)).equals(glb)).toBe(true)
    expect(await exists(incomingKey(uploadIdOf(job)))).toBe(false)
    expect((await jobsOfScan()).docs).toHaveLength(0)
    firstKey = scan.gameAsset!.key!

    // Preview and Poster come later, so the Valuable isn't shown in the app yet.
    const after = await payload.findByID({ collection: 'valuables', id: valuable.id, depth: 0 })
    expect(after.scanReady).toBe(false)
  })

  it('gives the Provider exactly one Grant on the first switch', async () => {
    const grants = await grantsOfProvider()

    expect(grants.docs).toHaveLength(1)
    expect(grants.docs[0]).toMatchObject({ origin: 'granted', price: 0, paymentStatus: 'Completed' })
    expect(grants.docs[0].paymentMethod ?? null).toBeNull()
  })

  it('replaces the live Game asset, deletes the previous revision and adds no Grant', async () => {
    const replacement = testGlb(8192, 2)
    await uploadAndCommit(replacement)

    await runWorker()

    const scan = await getScan()
    expect(scan.gameAsset?.key).toMatch(GAME_ASSET_KEY)
    expect(scan.gameAsset?.key).not.toBe(firstKey)
    expect(scan.gameAsset?.sha256).toBe(createHash('sha256').update(replacement).digest('hex'))
    expect(await exists(firstKey)).toBe(false)
    expect((await grantsOfProvider()).docs).toHaveLength(1)
    firstKey = scan.gameAsset!.key!
  })

  it('fails a non-GLB with a clear error, keeps the live version and deletes the upload', async () => {
    const before = await getScan()
    const uploadId = await uploadAndCommit(Buffer.from('this is an OBJ file, renamed to .glb\n'.repeat(20)))

    await runWorker()

    const scan = await getScan()
    expect(scan.pending).toMatchObject({ uploadId, state: 'failed' })
    expect(scan.pending?.problems).toEqual([
      expect.objectContaining({ message: 'The file is not a GLB (binary glTF).', hint: expect.any(String) }),
    ])
    expect(scan.gameAsset).toEqual(before.gameAsset)
    expect(await exists(firstKey)).toBe(true)
    expect(await exists(incomingKey(uploadId))).toBe(false)
  })

  it('runs one job at a time per Scan and discards an upload a newer one replaced', async () => {
    const older = await uploadAndCommit(testGlb(1024, 3))
    const newer = await uploadAndCommit(testGlb(1024, 4))
    expect((await jobsOfScan()).docs).toHaveLength(2)

    await runWorker()

    // Only the older job ran: it found itself replaced and deleted its file.
    expect((await jobsOfScan()).docs.map(uploadIdOf)).toEqual([newer])
    expect(await exists(incomingKey(older))).toBe(false)
    expect((await getScan()).pending).toMatchObject({ uploadId: newer, state: 'queued' })

    await runWorker()

    const scan = await getScan()
    expect(scan.gameAsset?.sha256).toBe(createHash('sha256').update(testGlb(1024, 4)).digest('hex'))
    expect(scan.pending?.state ?? null).toBeNull()
    expect(await exists(firstKey)).toBe(false)
  })
})

describe('checkGlb', () => {
  let dir: string
  const check = async (bytes: Buffer) => {
    const file = path.join(dir, `${Math.random().toString(36).slice(2)}.glb`)
    await writeFile(file, bytes)
    return checkGlb(file)
  }

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'glb-check-'))
  })
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('accepts a GLB', async () => {
    expect(await check(testGlb(64))).toBeNull()
  })

  it.each([
    ['an empty file', () => Buffer.alloc(0), 'not a GLB'],
    ['a .gltf (JSON) file', () => Buffer.from('{"asset":{"version":"2.0"}}'), 'not a GLB'],
    [
      'glTF version 1',
      () => {
        const glb = testGlb(64)
        glb.writeUInt32LE(1, 4)
        return glb
      },
      'version 1',
    ],
    ['a truncated file', () => testGlb(64).subarray(0, 60), 'damaged'],
    [
      'a broken JSON chunk',
      () => {
        const glb = testGlb(64)
        glb.write('}', 20)
        return glb
      },
      'not valid JSON',
    ],
  ])('rejects %s', async (_, bytes, message) => {
    const problem = await check(bytes())
    expect(problem?.message).toContain(message)
    expect(problem?.hint).toBeTruthy()
  })
})
