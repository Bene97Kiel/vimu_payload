import { getPayload, handleEndpoints, Payload } from 'payload'
import config from '@/payload.config'
import type { Provider, Scan, User, Valuable } from '@/payload-types'
import { DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3'

import { incomingKey } from '@/lib/scanUploads'
import { PRIVATE_BUCKET, storeClient } from '@/lib/storage'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Needs the store: `docker compose up -d garage garage-init caddy` (ARCHITECTURE.md §4.1).

let payload: Payload
const tokens: Record<string, string> = {}
let providerDocA: Provider
let valuable: Valuable
let audioValuable: Valuable
let movieValuable: Valuable
let siteId: string
let categoryId: string
let mediaId: string
const uploadedKeys: string[] = []

// Own fixture emails and titles: test files run in parallel against one database.
const PASSWORD = 'test1234'
const emails = {
  admin: 'scan-uploads-admin@test.local',
  providerA: 'scan-uploads-provider-a@test.local',
  providerB: 'scan-uploads-provider-b@test.local',
  client: 'scan-uploads-client@test.local',
}
type Who = keyof typeof emails | 'anonymous'
const VALUABLE_TITLE = 'Scan upload test valuable'
const MAX_BYTES = 500 * 1024 * 1024

const post = async (path: string, who: Who, body: unknown) => {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (who !== 'anonymous') headers.set('authorization', `JWT ${tokens[who]}`)
  const response = await handleEndpoints({
    config,
    path: `/api/scans${path}`,
    request: new Request(`http://localhost:3000/api/scans${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }),
  })
  return { status: response.status, body: await response.json() }
}

const requestLink = (who: Who, overrides: Record<string, unknown> = {}) =>
  post('/upload-url', who, {
    valuableId: valuable.id,
    rendition: 'game-asset',
    filename: 'statue.glb',
    size: 64,
    ...overrides,
  })

const commit = (who: Who, uploadId: unknown) => post('/commit', who, { uploadId })

const putFile = async (url: string, bytes: Uint8Array) => {
  const response = await fetch(url, { method: 'PUT', body: bytes })
  return response.status
}

const scanOf = async (valuableId: string) =>
  (
    await payload.find({
      collection: 'scans',
      where: { valuable: { equals: valuableId } },
      depth: 0,
      overrideAccess: true,
    })
  ).docs

async function cleanup() {
  const valuables = await payload.find({
    collection: 'valuables',
    where: { title: { equals: VALUABLE_TITLE } },
    depth: 0,
    pagination: false,
  })
  const valuableIds = valuables.docs.map((doc) => doc.id)
  if (valuableIds.length > 0) {
    // Commits queue Game asset jobs; nothing runs them in this file.
    const scans = await payload.find({
      collection: 'scans',
      where: { valuable: { in: valuableIds } },
      depth: 0,
      pagination: false,
    })
    await payload.delete({
      collection: 'payload-jobs',
      where: { concurrencyKey: { in: scans.docs.map((scan) => `scan:${scan.id}`) } },
    })
    await payload.delete({ collection: 'scans', where: { valuable: { in: valuableIds } } })
    await payload.delete({ collection: 'valuables', where: { id: { in: valuableIds } } })
  }
  const users = await payload.find({
    collection: 'users',
    where: { email: { in: Object.values(emails) } },
    depth: 0,
    pagination: false,
  })
  const userIds = users.docs.map((doc) => doc.id)
  if (userIds.length > 0) {
    await payload.delete({ collection: 'sites', where: { 'provider.user': { in: userIds } } })
    await payload.delete({ collection: 'providers', where: { user: { in: userIds } } })
    await payload.delete({ collection: 'users', where: { id: { in: userIds } } })
  }
}

const createValuable = (subtype: Valuable['subtype']) =>
  payload.create({
    collection: 'valuables',
    data: {
      site: siteId,
      publisher: providerDocA.user as string,
      provider: providerDocA.id,
      type: 'Artefact',
      subtype,
      title: VALUABLE_TITLE,
      category: categoryId,
      data: { title: VALUABLE_TITLE },
      location: [10, 50],
      price: 10,
    },
  })

describe('Scan uploads', () => {
  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    await cleanup()

    const users: Partial<Record<keyof typeof emails, User>> = {}
    for (const [who, role] of [
      ['admin', 'admin'],
      ['providerA', 'provider'],
      ['providerB', 'provider'],
      ['client', 'client'],
    ] as const) {
      users[who] = await payload.create({
        collection: 'users',
        data: { email: emails[who], password: PASSWORD, name: 'Upload', surname: 'Test', role, _verified: true },
        disableVerificationEmail: true,
      })
      const login = await payload.login({ collection: 'users', data: { email: emails[who], password: PASSWORD } })
      tokens[who] = login.token!
    }

    providerDocA = await payload.create({
      collection: 'providers',
      data: { name: 'Upload Provider A', user: users.providerA!.id },
    })
    await payload.create({ collection: 'providers', data: { name: 'Upload Provider B', user: users.providerB!.id } })

    const media = await payload.create({
      collection: 'media',
      data: { alt: 'scan upload test icon' },
      file: { data: Buffer.from('test'), mimetype: 'text/plain', name: 'scan-upload-icon.txt', size: 4 },
    })
    mediaId = media.id
    categoryId = (await payload.create({ collection: 'categories', data: { name: 'Upload Test Category', icon: media.id } })).id
    siteId = (
      await payload.create({
        collection: 'sites',
        data: {
          title: 'Upload Test Site',
          provider: providerDocA.id,
          time: '9-5',
          location: [10, 50],
          address: 'Test Address',
          isAvailable: true,
        },
      })
    ).id

    valuable = await createValuable('SCULPTURE')
    audioValuable = await createValuable('AUDIO')
    movieValuable = await createValuable('MOVIE')
  })

  afterAll(async () => {
    await Promise.allSettled(
      uploadedKeys.map((key) => storeClient().send(new DeleteObjectCommand({ Bucket: PRIVATE_BUCKET, Key: key }))),
    )
    await cleanup()
    await payload.delete({ collection: 'categories', id: categoryId })
    await payload.delete({ collection: 'media', id: mediaId })
  })

  describe('POST /api/scans/upload-url', () => {
    it.each<Who>(['anonymous', 'client', 'providerB'])('refuses %s with 403 and creates no Scan', async (who) => {
      const { status, body } = await requestLink(who)

      expect(status).toBe(403)
      expect(body.errors[0].code).toBe('forbidden')
      expect(await scanOf(valuable.id)).toHaveLength(0)
    })

    it('creates and links the Scan on the first request from the Valuable’s Provider', async () => {
      const { status, body } = await requestLink('providerA')

      expect(status).toBe(200)
      const scans = await scanOf(valuable.id)
      expect(scans).toHaveLength(1)
      expect(body.scanId).toBe(scans[0].id)
      const linked = await payload.findByID({ collection: 'valuables', id: valuable.id, depth: 0 })
      expect(linked.scan).toBe(scans[0].id)
    })

    it('reuses the Scan for later requests, also from an admin', async () => {
      const first = await requestLink('providerA')
      const second = await requestLink('admin')

      expect(second.status).toBe(200)
      expect(second.body.scanId).toBe(first.body.scanId)
      expect(second.body.uploadId).not.toBe(first.body.uploadId)
      expect(await scanOf(valuable.id)).toHaveLength(1)
    })

    it('signs a 15-minute PUT into vimu-private/incoming/<uploadId> with the size fixed', async () => {
      const before = Date.now()
      const { body } = await requestLink('providerA', { size: 1234 })
      const url = new URL(body.url)
      const endpoint = (process.env.S3_ENDPOINT ?? '').replace(/\/+$/, '')

      expect(`${url.origin}${url.pathname}`).toBe(`${endpoint}/${PRIVATE_BUCKET}/incoming/${body.uploadId}`)
      expect(url.searchParams.get('X-Amz-Expires')).toBe('900')
      expect(url.searchParams.get('X-Amz-SignedHeaders')?.split(';')).toContain('content-length')
      const expiresIn = new Date(body.expiresAt).getTime() - before
      expect(expiresIn).toBeGreaterThan(14 * 60 * 1000)
      expect(expiresIn).toBeLessThanOrEqual(15 * 60 * 1000 + 1000)
    })

    it('lets the store accept only a body of the signed size', async () => {
      const bytes = new Uint8Array(64).fill(7)
      const { body } = await requestLink('providerA', { size: bytes.length })
      uploadedKeys.push(incomingKey(body.uploadId))

      expect(await putFile(body.url, bytes.subarray(1))).toBe(403)
      expect(await putFile(body.url, bytes)).toBe(200)
      const head = await storeClient().send(
        new HeadObjectCommand({ Bucket: PRIVATE_BUCKET, Key: incomingKey(body.uploadId) }),
      )
      expect(head.ContentLength).toBe(bytes.length)
    })

    it('accepts exactly 500 MB and refuses one byte more', async () => {
      expect((await requestLink('providerA', { size: MAX_BYTES })).status).toBe(200)

      const { status, body } = await requestLink('providerA', { size: MAX_BYTES + 1 })
      expect(status).toBe(400)
      expect(body.errors[0].code).toBe('too_large')
    })

    it.each([
      ['a file that is not .glb', { filename: 'statue.gltf' }, 'wrong_type'],
      ['a zip', { filename: 'statue.glb.zip' }, 'wrong_type'],
      ['a missing filename', { filename: undefined }, 'wrong_type'],
      ['size 0', { size: 0 }, 'invalid_request'],
      ['a fractional size', { size: 12.5 }, 'invalid_request'],
      ['a size given as text', { size: '64' }, 'invalid_request'],
      ['another Rendition', { rendition: 'source', filename: 'raw.zip' }, 'unsupported_rendition'],
    ])('refuses %s with 400', async (_, overrides, code) => {
      const { status, body } = await requestLink('providerA', overrides)

      expect(status).toBe(400)
      expect(body.errors[0].code).toBe(code)
    })

    it('accepts an upper-case .GLB extension', async () => {
      expect((await requestLink('providerA', { filename: 'STATUE.GLB' })).status).toBe(200)
    })

    it.each([
      ['AUDIO', () => audioValuable],
      ['MOVIE', () => movieValuable],
    ])('refuses %s Valuables and creates no Scan', async (_, target) => {
      const { status, body } = await requestLink('admin', { valuableId: target().id })

      expect(status).toBe(400)
      expect(body.errors[0].code).toBe('no_scan')
      expect(await scanOf(target().id)).toHaveLength(0)
    })

    it.each([
      ['an unknown id', '000000000000000000000000'],
      ['an id the database cannot parse', 'not-an-id'],
    ])('answers 404 for %s', async (_, valuableId) => {
      const { status } = await requestLink('admin', { valuableId })
      expect(status).toBe(404)
    })
  })

  describe('POST /api/scans/commit', () => {
    let uploadId: string

    beforeAll(async () => {
      const bytes = new Uint8Array(64).fill(1)
      const { body } = await requestLink('providerA', { size: bytes.length })
      uploadId = body.uploadId
      uploadedKeys.push(incomingKey(uploadId))
      expect(await putFile(body.url, bytes)).toBe(200)
    })

    it('answers 409 while the file is not uploaded', async () => {
      const { body: link } = await requestLink('providerA')
      const { status, body } = await commit('providerA', link.uploadId)

      expect(status).toBe(409)
      expect(body.errors[0].code).toBe('not_uploaded')
    })

    it.each<Who>(['anonymous', 'client', 'providerB'])('refuses %s with 403', async (who) => {
      const { status } = await commit(who, uploadId)

      expect(status).toBe(403)
      const [scan] = await scanOf(valuable.id)
      expect(scan.pending?.uploadId ?? null).not.toBe(uploadId)
    })

    it('refuses a made-up upload id with 400', async () => {
      expect((await commit('providerA', 'whatever')).status).toBe(400)
      expect((await commit('providerA', undefined)).status).toBe(400)
    })

    it('refuses an upload id changed to another Rendition with 400', async () => {
      const changed = uploadId.replace('.game-asset.', '.preview.')
      expect((await commit('providerA', changed)).status).toBe(400)
    })

    it('answers 404 for an upload id of an unknown Scan', async () => {
      const unknown = uploadId.replace(/^[^.]+/, '000000000000000000000000')
      expect((await commit('admin', unknown)).status).toBe(404)
    })

    it('records the upload as the pending one, queued', async () => {
      const { status, body } = await commit('providerA', uploadId)

      expect(status).toBe(200)
      expect(body.pending).toMatchObject({ uploadId, rendition: 'game-asset', state: 'queued' })
      const [scan] = await scanOf(valuable.id)
      expect(scan.pending).toMatchObject({ uploadId, rendition: 'game-asset', state: 'queued' })
    })

    it('changes nothing when the same upload is committed again', async () => {
      const [before] = await scanOf(valuable.id)
      const { status, body } = await commit('providerA', uploadId)
      const [after] = await scanOf(valuable.id)

      expect(status).toBe(200)
      expect(body.pending.uploadId).toBe(uploadId)
      expect(after.updatedAt).toBe(before.updatedAt)
    })

    it('lets a newer upload from an admin replace the pending one', async () => {
      const bytes = new Uint8Array(32).fill(2)
      const { body: link } = await requestLink('admin', { size: bytes.length })
      uploadedKeys.push(incomingKey(link.uploadId))
      expect(await putFile(link.url, bytes)).toBe(200)

      const { status } = await commit('admin', link.uploadId)

      expect(status).toBe(200)
      const [scan] = (await scanOf(valuable.id)) as Scan[]
      expect(scan.pending).toMatchObject({ uploadId: link.uploadId, state: 'queued' })
    })
  })
})
