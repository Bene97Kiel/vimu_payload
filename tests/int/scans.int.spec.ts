import { Forbidden, getPayload, Payload } from 'payload'
import config from '@/payload.config'
import type { Provider, Scan, User, Valuable } from '@/payload-types'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

let payload: Payload
let admin: User
let providerA: User
let providerB: User
let client: User
let providerDocA: Provider
let providerDocB: Provider
let valuable: Valuable
let scan: Scan
let siteId: string
let categoryId: string
let mediaId: string

// Own fixture emails and titles: test files run in parallel against one database.
const emails = {
  admin: 'scans-admin@test.local',
  providerA: 'scans-provider-a@test.local',
  providerB: 'scans-provider-b@test.local',
  client: 'scans-client@test.local',
}
const VALUABLE_TITLE = 'Scan test valuable'

const createUser = (email: string, role: User['role']) =>
  payload.create({
    collection: 'users',
    data: { email, password: 'test1234', name: 'Scan', surname: 'Test', role },
    disableVerificationEmail: true,
  })

async function cleanup() {
  const valuables = await payload.find({
    collection: 'valuables',
    where: { title: { equals: VALUABLE_TITLE } },
    depth: 0,
    pagination: false,
  })
  const valuableIds = valuables.docs.map((doc) => doc.id)
  if (valuableIds.length > 0) {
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

describe('Scans', () => {
  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    await cleanup()

    admin = await createUser(emails.admin, 'admin')
    providerA = await createUser(emails.providerA, 'provider')
    providerB = await createUser(emails.providerB, 'provider')
    client = await createUser(emails.client, 'client')

    providerDocA = await payload.create({
      collection: 'providers',
      data: { name: 'Scan Provider A', user: providerA.id },
    })
    providerDocB = await payload.create({
      collection: 'providers',
      data: { name: 'Scan Provider B', user: providerB.id },
    })

    const media = await payload.create({
      collection: 'media',
      data: { alt: 'scan test icon' },
      file: { data: Buffer.from('test'), mimetype: 'text/plain', name: 'scan-test-icon.txt', size: 4 },
    })
    mediaId = media.id
    const category = await payload.create({
      collection: 'categories',
      data: { name: 'Scan Test Category', icon: media.id },
    })
    categoryId = category.id
    const site = await payload.create({
      collection: 'sites',
      data: {
        title: 'Scan Test Site',
        provider: providerDocA.id,
        time: '9-5',
        location: [10, 50],
        address: 'Test Address',
        isAvailable: true,
      },
    })
    siteId = site.id

    valuable = await payload.create({
      collection: 'valuables',
      data: {
        site: site.id,
        publisher: providerA.id,
        provider: providerDocA.id,
        type: 'Artefact',
        subtype: 'SCULPTURE',
        title: VALUABLE_TITLE,
        category: category.id,
        data: { title: VALUABLE_TITLE },
        location: [10, 50],
        price: 10,
      },
    })

    // The server creates the Scan and links it (Local API, overrideAccess by default).
    scan = await payload.create({
      collection: 'scans',
      data: {
        valuable: valuable.id,
        gameAsset: {
          key: 'scans/x/game-asset-01.glb',
          size: 1234,
          sha256: 'abc123',
          triangles: 900000,
          textures: [{ width: 4096, height: 4096 }],
          warnings: [{ message: 'Over the triangle target' }],
        },
        source: { key: 'scans/x/source-01.zip', size: 99, filename: 'raw-export.zip' },
        preview: { key: 'scans/x/preview-01.glb', size: 456, triangles: 50000 },
        poster: { key: 'scans/x/poster-01.webp' },
        pending: { uploadId: 'up-1', rendition: 'game-asset', state: 'processing', step: 'validate' },
      },
    })
    valuable = await payload.update({
      collection: 'valuables',
      id: valuable.id,
      data: { scan: scan.id },
    })
  })

  afterAll(async () => {
    await cleanup()
    await payload.delete({ collection: 'categories', id: categoryId })
    await payload.delete({ collection: 'media', id: mediaId })
  })

  describe('reading', () => {
    it.each([
      ['anonymous', () => undefined],
      ['a client', () => client],
    ])('lets %s read the live Preview and Poster but not the private fields', async (_, user) => {
      const doc = await payload.findByID({
        collection: 'scans',
        id: scan.id,
        user: user(),
        overrideAccess: false,
      })

      expect(doc.preview?.key).toBe('scans/x/preview-01.glb')
      expect(doc.poster?.key).toBe('scans/x/poster-01.webp')
      expect(doc.gameAsset).toBeUndefined()
      expect(doc.source).toBeUndefined()
      expect(doc.pending).toBeUndefined()
    })

    it.each([
      ['the Valuable’s Provider', () => providerA],
      ['an admin', () => admin],
    ])('lets %s read the Game asset, Source and pending upload', async (_, user) => {
      const doc = await payload.findByID({
        collection: 'scans',
        id: scan.id,
        user: user(),
        overrideAccess: false,
      })

      expect(doc.gameAsset?.sha256).toBe('abc123')
      expect(doc.gameAsset?.textures).toEqual([expect.objectContaining({ width: 4096, height: 4096 })])
      expect(doc.source?.filename).toBe('raw-export.zip')
      expect(doc.pending?.state).toBe('processing')
      expect(doc.preview?.key).toBe('scans/x/preview-01.glb')
    })

    it('hides the Scan from another Provider', async () => {
      const result = await payload.find({
        collection: 'scans',
        where: { id: { equals: scan.id } },
        user: providerB,
        overrideAccess: false,
      })

      expect(result.totalDocs).toBe(0)
    })

    it('applies the same rules when the Scan is populated through its Valuable', async () => {
      const doc = await payload.findByID({
        collection: 'valuables',
        id: valuable.id,
        depth: 1,
        overrideAccess: false,
      })
      const populated = doc.scan as Scan

      expect(populated.preview?.key).toBe('scans/x/preview-01.glb')
      expect(populated.gameAsset).toBeUndefined()
      expect(populated.source).toBeUndefined()
    })
  })

  describe('writing', () => {
    it.each([
      ['a client', () => client],
      ['the Valuable’s Provider', () => providerA],
      ['an admin', () => admin],
    ])('forbids %s from creating, updating or deleting Scans', async (_, user) => {
      await expect(
        payload.create({
          collection: 'scans',
          data: { valuable: valuable.id },
          user: user(),
          overrideAccess: false,
        }),
      ).rejects.toBeInstanceOf(Forbidden)

      await expect(
        payload.update({
          collection: 'scans',
          id: scan.id,
          data: { poster: { key: 'scans/x/hacked.webp' } },
          user: user(),
          overrideAccess: false,
        }),
      ).rejects.toBeInstanceOf(Forbidden)

      await expect(
        payload.delete({ collection: 'scans', id: scan.id, user: user(), overrideAccess: false }),
      ).rejects.toBeInstanceOf(Forbidden)

      const unchanged = await payload.findByID({ collection: 'scans', id: scan.id })
      expect(unchanged.poster?.key).toBe('scans/x/poster-01.webp')
    })

    it('allows only one Scan per Valuable', async () => {
      await expect(
        payload.create({ collection: 'scans', data: { valuable: valuable.id } }),
      ).rejects.toThrow()
    })
  })

  describe('Valuable fields', () => {
    it('defaults scanReady to false and ignores scan and scanReady from a Provider on create', async () => {
      const created = await payload.create({
        collection: 'valuables',
        data: {
          site: siteId,
          publisher: providerA.id,
          provider: providerDocA.id,
          type: 'Artefact',
          title: VALUABLE_TITLE,
          category: categoryId,
          data: { title: VALUABLE_TITLE },
          location: [10, 50],
          price: 10,
          scan: scan.id,
          scanReady: true,
        },
        user: providerA,
        overrideAccess: false,
      })

      expect(created.scanReady).toBe(false)
      expect(created.scan ?? null).toBeNull()
    })

    it.each([
      ['the Valuable’s Provider', () => providerA],
      ['an admin', () => admin],
    ])('ignores scan and scanReady from %s on update', async (_, user) => {
      const updated = await payload.update({
        collection: 'valuables',
        id: valuable.id,
        data: { scanReady: true, scan: null },
        user: user(),
        overrideAccess: false,
        depth: 0,
      })

      expect(updated.scanReady).toBe(false)
      expect(updated.scan).toBe(scan.id)
    })

    it('lets the server set scanReady', async () => {
      const updated = await payload.update({
        collection: 'valuables',
        id: valuable.id,
        data: { scanReady: true },
        depth: 0,
      })
      expect(updated.scanReady).toBe(true)

      await payload.update({ collection: 'valuables', id: valuable.id, data: { scanReady: false } })
    })
  })
})
