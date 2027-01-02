import { getPayload, handleEndpoints, Payload } from 'payload'
import config from '@/payload.config'
import type { Provider, Scan, User, Valuable } from '@/payload-types'
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3'
import { NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
import draco3d from 'draco3dgltf'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import sharp from 'sharp'

import { checkGlb, glbTriangles } from '@/lib/glb'
import { generatePreview, PREVIEW_TRIANGLES, simplifyRatio } from '@/lib/preview'
import { incomingKey } from '@/lib/scanUploads'
import { PRIVATE_BUCKET, PUBLIC_BUCKET, publicFileUrl, storeClient } from '@/lib/storage'
import { testGlb } from '../helpers/glb'
import { meshGlb, meshTriangles } from '../helpers/meshGlb'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Needs the store: `docker compose up -d garage garage-init caddy` (ARCHITECTURE.md §4.1), and
// the native gltfpack and Playwright's Chromium on this machine (ARCHITECTURE.md §3.9).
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
const REV_ID = '[0-9A-HJKMNP-TV-Z]{26}'
const GAME_ASSET_KEY = new RegExp(`^scans/[0-9a-f]{24}/game-asset-(${REV_ID})\\.glb$`)
const PREVIEW_KEY = new RegExp(`^scans/[0-9a-f]{24}/preview-(${REV_ID})\\.glb$`)
const POSTER_KEY = new RegExp(`^scans/[0-9a-f]{24}/poster-(${REV_ID})\\.jpg$`)

// A small Scan with a base colour larger than the Preview's 2048² limit, and one above the
// Preview's 50k-triangle budget.
const SMALL = { rings: 24, segments: 48, texture: [3000, 1500] as [number, number], seed: 1 }
const LARGE = { rings: 200, segments: 200, seed: 2 }

const sha256Of = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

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

/** Signs and PUTs a file the way the Scan panel does. Returns the upload id. */
const upload = async (bytes: Buffer): Promise<string> => {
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
  return link.uploadId
}

const commit = async (uploadId: string) => {
  const committed = await post('/commit', { uploadId })
  expect(committed.pending.state).toBe('queued')
}

const uploadAndCommit = async (bytes: Buffer): Promise<string> => {
  const uploadId = await upload(bytes)
  await commit(uploadId)
  return uploadId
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

const exists = async (bucket: string, key: string) => {
  try {
    await storeClient().send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
    return true
  } catch (error) {
    if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return false
    throw error
  }
}

const readObject = async (bucket: string, key: string) => {
  const object = await storeClient().send(new GetObjectCommand({ Bucket: bucket, Key: key }))
  return Buffer.from(await object.Body!.transformToByteArray())
}

/** Every key under `scans/<scanId>/` in a bucket. */
const scanFiles = async (bucket: string, id = scanId) => {
  const listed = await storeClient().send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `scans/${id}/` }))
  return (listed.Contents ?? []).map((object) => object.Key!).sort()
}

/** The live revision's keys, as they should be the only Scan files in each bucket. */
const liveFiles = (scan: Scan) => ({
  [PRIVATE_BUCKET]: [scan.gameAsset!.key!],
  [PUBLIC_BUCKET]: [scan.preview!.key!, scan.poster!.key!].sort(),
})

const readPreview = async (bytes: Buffer) => {
  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ 'draco3d.decoder': await draco3d.createDecoderModule() })
  return io.readBinary(new Uint8Array(bytes))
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
      for (const bucket of [PRIVATE_BUCKET, PUBLIC_BUCKET]) {
        for (const key of await scanFiles(bucket, scan.id)) {
          await storeClient().send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
        }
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

// Each job downloads, simplifies and renders in headless Chromium: seconds, not milliseconds.
describe('Game asset job', { timeout: 120_000 }, () => {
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

  let live: Scan

  it('queues one job on the scans queue when an upload is committed', async () => {
    const uploadId = await uploadAndCommit(await meshGlb(SMALL))

    const jobs = await jobsOfScan()
    expect(jobs.docs).toHaveLength(1)
    expect(jobs.docs[0]).toMatchObject({
      queue: 'scans',
      taskSlug: 'processGameAsset',
      input: { scanId, uploadId },
    })
  })

  it('makes the Game asset, Preview and Poster live together, and deletes the incoming file', async () => {
    const glb = await meshGlb(SMALL)
    const [job] = (await jobsOfScan()).docs

    await runWorker()

    const scan = await getScan()
    expect(scan.pending?.state ?? null).toBeNull()
    expect(scan.pending?.uploadId ?? null).toBeNull()
    expect(await exists(PRIVATE_BUCKET, incomingKey(uploadIdOf(job)))).toBe(false)
    expect((await jobsOfScan()).docs).toHaveLength(0)

    // Game asset: the upload as it was, with its triangles.
    expect(scan.gameAsset?.key).toMatch(GAME_ASSET_KEY)
    expect(scan.gameAsset?.key).toContain(`scans/${scanId}/`)
    expect(scan.gameAsset).toMatchObject({ size: glb.length, sha256: sha256Of(glb), triangles: meshTriangles(SMALL) })
    expect((await readObject(PRIVATE_BUCKET, scan.gameAsset!.key!)).equals(glb)).toBe(true)

    // All three share one revision id.
    const revId = GAME_ASSET_KEY.exec(scan.gameAsset!.key!)![1]
    expect(scan.preview?.key).toBe(`scans/${scanId}/preview-${revId}.glb`)
    expect(scan.poster?.key).toBe(`scans/${scanId}/poster-${revId}.jpg`)

    // Preview: under the budget, so not simplified; Draco geometry and a JPEG base colour of at most 2048².
    const previewBytes = await readObject(PUBLIC_BUCKET, scan.preview!.key!)
    expect(scan.preview).toMatchObject({
      size: previewBytes.length,
      triangles: meshTriangles(SMALL),
      replacedByAdmin: false,
      url: publicFileUrl(scan.preview!.key!),
    })
    const preview = await readPreview(previewBytes)
    expect(preview.getRoot().listExtensionsUsed().map((extension) => extension.extensionName)).toContain(
      'KHR_draco_mesh_compression',
    )
    const [baseColour] = preview.getRoot().listTextures()
    expect(baseColour.getMimeType()).toBe('image/jpeg')
    expect(baseColour.getSize()).toEqual([2048, 1024])

    // Poster: a 1024² JPEG, public on the files address.
    expect(scan.poster?.url).toBe(publicFileUrl(scan.poster!.key!))
    const response = await fetch(scan.poster!.url!)
    expect(response.status).toBe(200)
    const poster = await sharp(Buffer.from(await response.arrayBuffer())).metadata()
    expect(poster).toMatchObject({ format: 'jpeg', width: 1024, height: 1024 })

    // The Valuable can now be shown in the app.
    const after = await payload.findByID({ collection: 'valuables', id: valuable.id, depth: 0 })
    expect(after.scanReady).toBe(true)

    expect({ [PRIVATE_BUCKET]: await scanFiles(PRIVATE_BUCKET), [PUBLIC_BUCKET]: await scanFiles(PUBLIC_BUCKET) }).toEqual(
      liveFiles(scan),
    )
    live = scan
  })

  it('gives the Provider exactly one Grant on the first switch', async () => {
    const grants = await grantsOfProvider()

    expect(grants.docs).toHaveLength(1)
    expect(grants.docs[0]).toMatchObject({ origin: 'granted', price: 0, paymentStatus: 'Completed' })
    expect(grants.docs[0].paymentMethod ?? null).toBeNull()
  })

  it('simplifies a large Scan to the Preview budget, deletes the previous revision from both buckets and adds no Grant', async () => {
    const replacement = await meshGlb(LARGE)
    await uploadAndCommit(replacement)

    await runWorker()

    const scan = await getScan()
    expect(scan.gameAsset?.key).toMatch(GAME_ASSET_KEY)
    expect(scan.gameAsset?.key).not.toBe(live.gameAsset?.key)
    expect(scan.gameAsset).toMatchObject({ sha256: sha256Of(replacement), triangles: meshTriangles(LARGE) })
    expect(scan.preview?.key).toMatch(PREVIEW_KEY)
    expect(scan.poster?.key).toMatch(POSTER_KEY)
    expect(scan.preview?.triangles).toBeGreaterThan(PREVIEW_TRIANGLES * 0.8)
    expect(scan.preview?.triangles).toBeLessThanOrEqual(PREVIEW_TRIANGLES * 1.2)

    expect(await exists(PRIVATE_BUCKET, live.gameAsset!.key!)).toBe(false)
    expect(await exists(PUBLIC_BUCKET, live.preview!.key!)).toBe(false)
    expect(await exists(PUBLIC_BUCKET, live.poster!.key!)).toBe(false)
    expect({ [PRIVATE_BUCKET]: await scanFiles(PRIVATE_BUCKET), [PUBLIC_BUCKET]: await scanFiles(PUBLIC_BUCKET) }).toEqual(
      liveFiles(scan),
    )
    expect((await grantsOfProvider()).docs).toHaveLength(1)
    live = scan
  })

  it('fails a non-GLB with a clear error, keeps the live version and deletes the upload', async () => {
    const uploadId = await uploadAndCommit(Buffer.from('this is an OBJ file, renamed to .glb\n'.repeat(20)))

    await runWorker()

    const scan = await getScan()
    expect(scan.pending).toMatchObject({ uploadId, state: 'failed' })
    expect(scan.pending?.problems).toEqual([
      expect.objectContaining({ message: 'The file is not a GLB (binary glTF).', hint: expect.any(String) }),
    ])
    expect(scan.gameAsset).toEqual(live.gameAsset)
    expect(scan.preview).toEqual(live.preview)
    expect(scan.poster).toEqual(live.poster)
    expect(await exists(PRIVATE_BUCKET, live.gameAsset!.key!)).toBe(true)
    expect(await exists(PRIVATE_BUCKET, incomingKey(uploadId))).toBe(false)
  })

  it('fails a GLB without triangles, keeps the live version and deletes the upload', async () => {
    const uploadId = await uploadAndCommit(testGlb(64))

    await runWorker()

    const scan = await getScan()
    expect(scan.pending).toMatchObject({ uploadId, state: 'failed' })
    expect(scan.pending?.problems).toEqual([
      expect.objectContaining({ message: expect.stringContaining('no triangles'), hint: expect.any(String) }),
    ])
    expect(scan.preview).toEqual(live.preview)
    expect(await exists(PRIVATE_BUCKET, incomingKey(uploadId))).toBe(false)
    expect({ [PRIVATE_BUCKET]: await scanFiles(PRIVATE_BUCKET), [PUBLIC_BUCKET]: await scanFiles(PUBLIC_BUCKET) }).toEqual(
      liveFiles(live),
    )
  })

  it('runs one job at a time per Scan and discards an upload a newer one replaced', async () => {
    const older = await uploadAndCommit(await meshGlb({ seed: 3 }))
    const newer = await uploadAndCommit(await meshGlb({ seed: 4 }))
    expect((await jobsOfScan()).docs).toHaveLength(2)

    await runWorker()

    // Only the older job ran: it found itself replaced and deleted its file.
    expect((await jobsOfScan()).docs.map(uploadIdOf)).toEqual([newer])
    expect(await exists(PRIVATE_BUCKET, incomingKey(older))).toBe(false)
    expect((await getScan()).pending).toMatchObject({ uploadId: newer, state: 'queued' })

    await runWorker()

    const scan = await getScan()
    expect(scan.gameAsset?.sha256).toBe(sha256Of(await meshGlb({ seed: 4 })))
    expect(scan.pending?.state ?? null).toBeNull()
    expect({ [PRIVATE_BUCKET]: await scanFiles(PRIVATE_BUCKET), [PUBLIC_BUCKET]: await scanFiles(PUBLIC_BUCKET) }).toEqual(
      liveFiles(scan),
    )
    live = scan
  })

  it('discards the Game asset, Preview and Poster of an upload replaced while its Poster was rendered', async () => {
    const replaced = await uploadAndCommit(await meshGlb({ seed: 5 }))
    const newer = await upload(await meshGlb({ seed: 6 }))

    // Commits the newer upload while the job renders the Poster: its switch then finds itself replaced.
    const worker = runWorker()
    for (let pending = (await getScan()).pending; pending?.step !== 'poster'; pending = (await getScan()).pending) {
      // Rendering takes seconds, so the poll can't miss it; if it did, the job would go live.
      expect(pending?.uploadId).toBe(replaced)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    await commit(newer)
    await worker

    const scan = await getScan()
    expect(scan.pending).toMatchObject({ uploadId: newer, state: 'queued' })
    expect(scan.gameAsset).toEqual(live.gameAsset)
    expect(scan.preview).toEqual(live.preview)
    expect(scan.poster).toEqual(live.poster)
    expect(await exists(PRIVATE_BUCKET, incomingKey(replaced))).toBe(false)
    // Nothing of the replaced upload is left in either bucket.
    expect({ [PRIVATE_BUCKET]: await scanFiles(PRIVATE_BUCKET), [PUBLIC_BUCKET]: await scanFiles(PUBLIC_BUCKET) }).toEqual(
      liveFiles(live),
    )

    await runWorker()

    const after = await getScan()
    expect(after.gameAsset?.sha256).toBe(sha256Of(await meshGlb({ seed: 6 })))
    expect({ [PRIVATE_BUCKET]: await scanFiles(PRIVATE_BUCKET), [PUBLIC_BUCKET]: await scanFiles(PUBLIC_BUCKET) }).toEqual(
      liveFiles(after),
    )
  })
})

describe('checkGlb and glbTriangles', () => {
  let dir: string
  const write = async (bytes: Buffer) => {
    const file = path.join(dir, `${Math.random().toString(36).slice(2)}.glb`)
    await writeFile(file, bytes)
    return file
  }
  const check = async (bytes: Buffer) => checkGlb(await write(bytes))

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

  it('counts the triangles of a mesh, and none in an empty scene', async () => {
    expect(await glbTriangles(await write(await meshGlb({ rings: 10, segments: 20 })))).toBe(400)
    expect(await glbTriangles(await write(testGlb(64)))).toBe(0)
  })
})

describe('generatePreview', () => {
  it('aims for 50k triangles, and never asks gltfpack for more than the source has', () => {
    expect(simplifyRatio(200_000)).toBe(0.25)
    expect(simplifyRatio(50_000)).toBe(1)
    expect(simplifyRatio(1_000)).toBe(1)
  })

  it('says how to install gltfpack when it is missing', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'preview-'))
    const previous = process.env.GLTFPACK_PATH
    process.env.GLTFPACK_PATH = path.join(dir, 'no-gltfpack-here')
    try {
      const gameAsset = path.join(dir, 'in.glb')
      await writeFile(gameAsset, await meshGlb())
      await expect(
        generatePreview({ gameAsset, output: path.join(dir, 'out.glb'), sourceTriangles: 1024, workDir: dir }),
      ).rejects.toThrow(/gltfpack not found .*GLTFPACK_PATH/)
    } finally {
      if (previous === undefined) delete process.env.GLTFPACK_PATH
      else process.env.GLTFPACK_PATH = previous
      await rm(dir, { recursive: true, force: true })
    }
  })
})
