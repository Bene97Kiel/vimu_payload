import { test, expect, type Page } from '@playwright/test'
import { DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3'
import { getPayload, type Payload } from 'payload'

import config from '../../src/payload.config.js'
import { PRIVATE_BUCKET, storeClient } from '../../src/lib/storage.js'
import { login } from '../helpers/login'

// Needs the store (`docker compose up -d garage garage-init caddy`) and the admin
// served at NEXT_PUBLIC_SERVER_URL (http://localhost:3000), the origin the
// private bucket's CORS rule allows.

const SERVER = 'http://localhost:3000'
const provider = { email: 'scan-upload-e2e@test.local', password: 'test1234' }
const TITLE = 'Scan upload e2e valuable'

/** A valid GLB with an empty scene and one binary buffer of `binBytes` (a multiple of 4). */
const testGlb = (binBytes: number): Buffer => {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8)
    head.writeUInt32LE(data.length, 0)
    head.write(type, 4)
    return Buffer.concat([head, data])
  }
  const json = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, buffers: [{ byteLength: binBytes }] }))
  const jsonChunk = chunk('JSON', Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]))
  const binChunk = chunk('BIN\0', Buffer.alloc(binBytes, 0x5a))
  const header = Buffer.alloc(12)
  header.write('glTF', 0)
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(12 + jsonChunk.length + binChunk.length, 8)
  return Buffer.concat([header, jsonChunk, binChunk])
}

let payload: Payload
let page: Page
let valuableId: string
let audioValuableId: string
const created: { categoryId?: string; mediaId?: string } = {}
let incomingKey: string | undefined

async function cleanup() {
  const valuables = await payload.find({
    collection: 'valuables',
    where: { title: { equals: TITLE } },
    depth: 0,
    pagination: false,
  })
  const ids = valuables.docs.map((doc) => doc.id)
  if (ids.length > 0) {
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
  test.beforeAll(async ({ browser }) => {
    payload = await getPayload({ config })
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
    if (incomingKey) {
      await storeClient().send(new DeleteObjectCommand({ Bucket: PRIVATE_BUCKET, Key: incomingKey }))
    }
    await cleanup()
    if (created.categoryId) await payload.delete({ collection: 'categories', id: created.categoryId })
    if (created.mediaId) await payload.delete({ collection: 'media', id: created.mediaId })
  })

  test('the Provider uploads a Game asset straight to the store and sees it queued', async () => {
    const glb = testGlb(256 * 1024)
    const payloadRequests: { url: string; method: string; bytes: number }[] = []
    const storePuts: string[] = []
    page.on('request', (request) => {
      if (request.url().startsWith(SERVER)) {
        payloadRequests.push({ url: request.url(), method: request.method(), bytes: request.postDataBuffer()?.length ?? 0 })
      } else if (request.method() === 'PUT') {
        storePuts.push(request.url())
      }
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
    await panel.getByRole('button', { name: 'Upload', exact: true }).click()

    await expect(panel.getByTestId('scan-pending-state')).toHaveText('Queued')

    const valuable = await payload.findByID({ collection: 'valuables', id: valuableId, depth: 0 })
    expect(valuable.scan).toBeTruthy()
    const scan = await payload.findByID({ collection: 'scans', id: valuable.scan as string, depth: 0 })
    expect(scan.pending).toMatchObject({ rendition: 'game-asset', state: 'queued' })

    // The file is in vimu-private/incoming/<uploadId>, and only the store received it.
    incomingKey = `incoming/${scan.pending!.uploadId}`
    const head = await storeClient().send(new HeadObjectCommand({ Bucket: PRIVATE_BUCKET, Key: incomingKey }))
    expect(head.ContentLength).toBe(glb.length)
    const endpoint = (process.env.S3_ENDPOINT ?? '').replace(/\/+$/, '')
    expect(storePuts.map((url) => url.split('?')[0])).toEqual([`${endpoint}/${PRIVATE_BUCKET}/${incomingKey}`])
    expect(payloadRequests.filter((r) => r.method === 'POST').map((r) => new URL(r.url).pathname)).toEqual(
      expect.arrayContaining(['/api/scans/upload-url', '/api/scans/commit']),
    )
    expect(Math.max(...payloadRequests.map((r) => r.bytes))).toBeLessThan(glb.length)
  })

  test('shows no Scan panel on an AUDIO Valuable', async () => {
    await page.goto(`${SERVER}/admin/collections/valuables/${audioValuableId}`)
    await expect(page.locator('#field-title')).toBeVisible()
    await expect(page.getByTestId('scan-panel')).toHaveCount(0)
  })
})
