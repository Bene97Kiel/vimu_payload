import { test, expect, type Page } from '@playwright/test'
import { DeleteObjectCommand, HeadObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3'
import { createHash } from 'node:crypto'
import { getPayload, type Payload } from 'payload'

import config from '../../src/payload.config.js'
import { PRIVATE_BUCKET, PUBLIC_BUCKET, publicFileUrl, storeClient } from '../../src/lib/storage.js'
import { meshGlb } from '../helpers/meshGlb'
import { login } from '../helpers/login'

// Needs the store (`docker compose up -d garage garage-init caddy`) and the admin
// served at NEXT_PUBLIC_SERVER_URL (http://localhost:3000), the origin the
// private bucket's CORS rule allows. The worker's job is run from this test, so
// the worker container need not run (if it does, either may process the upload);
// it needs the native gltfpack and Playwright's Chromium (ARCHITECTURE.md §3.9).

const SERVER = 'http://localhost:3000'
const provider = { email: 'scan-upload-e2e@test.local', password: 'test1234' }
const TITLE = 'Scan upload e2e valuable'

let payload: Payload
let page: Page
let valuableId: string
let audioValuableId: string
const created: { categoryId?: string; mediaId?: string } = {}
let glb: Buffer
let uploadId: string | undefined

const deleteKey = (key: string, bucket = PRIVATE_BUCKET) =>
  storeClient().send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))

const exists = async (key: string) => {
  try {
    await storeClient().send(new HeadObjectCommand({ Bucket: PRIVATE_BUCKET, Key: key }))
    return true
  } catch (error) {
    if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return false
    throw error
  }
}

async function cleanup() {
  const valuables = await payload.find({
    collection: 'valuables',
    where: { title: { equals: TITLE } },
    depth: 0,
    pagination: false,
  })
  const ids = valuables.docs.map((doc) => doc.id)
  if (ids.length > 0) {
    const scans = await payload.find({ collection: 'scans', where: { valuable: { in: ids } }, depth: 0 })
    for (const scan of scans.docs) {
      for (const bucket of [PRIVATE_BUCKET, PUBLIC_BUCKET]) {
        const listed = await storeClient().send(
          new ListObjectsV2Command({ Bucket: bucket, Prefix: `scans/${scan.id}/` }),
        )
        await Promise.all((listed.Contents ?? []).map((object) => deleteKey(object.Key!, bucket)))
      }
      await payload.delete({ collection: 'payload-jobs', where: { concurrencyKey: { equals: `scan:${scan.id}` } } })
    }
    await payload.delete({ collection: 'user-valuables', where: { valuable: { in: ids } } })
    await payload.delete({ collection: 'scans', where: { valuable: { in: ids } } })
    await payload.delete({ collection: 'valuables', where: { id: { in: ids } } })
  }
  const users = await payload.find({ collection: 'users', where: { email: { equals: provider.email } }, depth: 0 })
  for (const user of users.docs) {
    await payload.delete({ collection: 'sites', where: { 'provider.user': { equals: user.id } } })
    await payload.delete({ collection: 'providers', where: { user: { equals: user.id } } })
    await payload.delete({ collection: 'users', id: user.id })
  }
}

test.describe('Scan panel', () => {
  // The tests build on each other: upload, then processing.
  test.describe.configure({ mode: 'serial' })

  test.beforeAll(async ({ browser }) => {
    payload = await getPayload({ config })
    glb = await meshGlb({ rings: 64, segments: 128, texture: [512, 512] })
    await cleanup()

    const user = await payload.create({
      collection: 'users',
      data: { ...provider, name: 'Scan', surname: 'E2E', role: 'provider', _verified: true },
      disableVerificationEmail: true,
    })
    const providerDoc = await payload.create({ collection: 'providers', data: { name: 'Scan E2E Provider', user: user.id } })
    const media = await payload.create({
      collection: 'media',
      data: { alt: 'scan e2e icon' },
      file: { data: Buffer.from('test'), mimetype: 'text/plain', name: 'scan-e2e-icon.txt', size: 4 },
    })
    created.mediaId = media.id
    const category = await payload.create({ collection: 'categories', data: { name: 'Scan E2E Category', icon: media.id } })
    created.categoryId = category.id
    const site = await payload.create({
      collection: 'sites',
      data: {
        title: 'Scan E2E Site',
        provider: providerDoc.id,
        time: '9-5',
        location: [10, 50],
        address: 'Test Address',
        isAvailable: true,
      },
    })
    const base = {
      site: site.id,
      publisher: user.id,
      provider: providerDoc.id,
      type: 'Artefact' as const,
      title: TITLE,
      category: category.id,
      data: { title: TITLE },
      location: [10, 50] as [number, number],
      price: 0,
    }
    valuableId = (await payload.create({ collection: 'valuables', data: { ...base, subtype: 'STATUE' } })).id
    audioValuableId = (await payload.create({ collection: 'valuables', data: { ...base, subtype: 'AUDIO' } })).id

    page = await (await browser.newContext()).newPage()
    await login({ page, serverURL: SERVER, user: provider })
  })

  test.afterAll(async () => {
    if (uploadId) await deleteKey(`incoming/${uploadId}`).catch(() => {})
    await cleanup()
    if (created.categoryId) await payload.delete({ collection: 'categories', id: created.categoryId })
    if (created.mediaId) await payload.delete({ collection: 'media', id: created.mediaId })
  })

  test('the Provider uploads a Game asset straight to the store and sees it queued', async () => {
    const payloadRequests: { url: string; method: string; bytes: number }[] = []
    const storePuts: { url: string; status: number }[] = []
    page.on('request', (request) => {
      if (request.url().startsWith(SERVER)) {
        payloadRequests.push({ url: request.url(), method: request.method(), bytes: request.postDataBuffer()?.length ?? 0 })
      }
    })
    page.on('response', (response) => {
      if (response.request().method() === 'PUT') storePuts.push({ url: response.url(), status: response.status() })
    })

    await page.goto(`${SERVER}/admin/collections/valuables/${valuableId}`)
    const panel = page.getByTestId('scan-panel')
    await expect(panel).toBeVisible()
    await expect(panel.getByTestId('scan-live')).toContainText('Nothing live yet.')
    await expect(panel.getByTestId('scan-pending')).toContainText('No upload pending.')

    await panel.locator('input[type="file"]').setInputFiles({
      name: 'statue.glb',
      mimeType: 'model/gltf-binary',
      buffer: glb,
    })
    const committed = page.waitForResponse((response) => response.url().endsWith('/api/scans/commit'))
    await panel.getByRole('button', { name: 'Upload', exact: true }).click()
    const commit = await (await committed).json()

    expect(commit.pending).toMatchObject({ rendition: 'game-asset', state: 'queued' })
    uploadId = commit.pending.uploadId
    await expect(panel.getByTestId('scan-pending-state')).toHaveText('Queued')

    // The first link request created the Scan and linked it.
    const valuable = await payload.findByID({ collection: 'valuables', id: valuableId, depth: 0 })
    expect(valuable.scan).toBe(commit.scanId)

    // The file went to vimu-private/incoming/<uploadId>, and only the store received it.
    const endpoint = (process.env.S3_ENDPOINT ?? '').replace(/\/+$/, '')
    expect(storePuts.map((put) => ({ url: put.url.split('?')[0], status: put.status }))).toEqual([
      { url: `${endpoint}/${PRIVATE_BUCKET}/incoming/${uploadId}`, status: 200 },
    ])
    expect(payloadRequests.filter((r) => r.method === 'POST').map((r) => new URL(r.url).pathname)).toEqual(
      expect.arrayContaining(['/api/scans/upload-url', '/api/scans/commit']),
    )
    expect(Math.max(...payloadRequests.map((r) => r.bytes))).toBeLessThan(glb.length)
  })

  test('the panel shows the Game asset, Preview and Poster live once the worker has processed it', async () => {
    const valuable = await payload.findByID({ collection: 'valuables', id: valuableId, depth: 0 })
    const scanId = valuable.scan as string
    // One tick of the worker, limited to this Scan.
    await payload.jobs.run({ queue: 'scans', where: { concurrencyKey: { equals: `scan:${scanId}` } }, silent: true })

    const sha256 = createHash('sha256').update(glb).digest('hex')
    const panel = page.getByTestId('scan-panel')
    // The panel reloads every 5 s while the upload is pending.
    await expect(panel.getByTestId('scan-live')).toContainText(`sha256 ${sha256.slice(0, 12)}`, { timeout: 15_000 })
    await expect(panel.getByTestId('scan-pending')).toContainText('No upload pending.')

    const scan = await payload.findByID({ collection: 'scans', id: scanId, depth: 0 })
    expect(scan.gameAsset).toMatchObject({ size: glb.length, sha256, triangles: 64 * 128 * 2 })
    expect(await exists(scan.gameAsset!.key!)).toBe(true)
    expect(await exists(`incoming/${uploadId}`)).toBe(false)

    // The panel links to the live Preview and Poster on the files address.
    const live = panel.getByTestId('scan-live')
    await expect(live).toContainText(`Preview: `)
    await expect(live).toContainText('16,384 triangles')
    await expect(panel.getByTestId('scan-preview-link')).toHaveAttribute('href', publicFileUrl(scan.preview!.key!))
    await expect(panel.getByTestId('scan-poster-link')).toHaveAttribute('href', publicFileUrl(scan.poster!.key!))
    const poster = panel.getByTestId('scan-poster-link').locator('img')
    await expect(poster).toHaveAttribute('src', publicFileUrl(scan.poster!.key!))
    await expect.poll(() => poster.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(1024)
    const preview = await page.request.get(publicFileUrl(scan.preview!.key!))
    expect(preview.status()).toBe(200)
    expect((await preview.body()).length).toBe(scan.preview!.size)
  })

  test('shows no Scan panel on an AUDIO Valuable', async () => {
    await page.goto(`${SERVER}/admin/collections/valuables/${audioValuableId}`)
    await expect(page.locator('#field-title')).toBeVisible()
    await expect(page.getByTestId('scan-panel')).toHaveCount(0)
  })
})
