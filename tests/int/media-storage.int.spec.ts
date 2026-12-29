import { getPayload, Payload } from 'payload'
import config from '@/payload.config'
import type { Media, User } from '@/payload-types'
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { existsSync } from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Needs the store: `docker compose up -d garage garage-init caddy` (ARCHITECTURE.md §4.1).
const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT,
  region: process.env.S3_REGION,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? '',
  },
  forcePathStyle: true,
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
})

const objectExists = async (key: string): Promise<boolean> => {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: 'vimu-public', Key: key }))
    return true
  } catch (error) {
    if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) {
      return false
    }
    throw error
  }
}

const filesBase = (process.env.S3_PUBLIC_BASE_URL ?? '').replace(/\/+$/, '')
const PROVIDER_EMAIL = 'media-store-provider@test.local'

let payload: Payload
let provider: User
let media: Media
let png: Buffer

describe('Media in the object store', () => {
  beforeAll(async () => {
    payload = await getPayload({ config: await config })
    await payload.delete({ collection: 'users', where: { email: { equals: PROVIDER_EMAIL } } })
    provider = await payload.create({
      collection: 'users',
      data: { email: PROVIDER_EMAIL, password: 'test1234', name: 'Media', surname: 'Store', role: 'provider' },
      disableVerificationEmail: true,
    })

    png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#c33' } })
      .png()
      .toBuffer()

    // A space in the name checks that the URL is encoded.
    media = await payload.create({
      collection: 'media',
      data: { alt: 'media storage test' },
      file: { data: png, mimetype: 'image/png', name: 'media store test.png', size: png.length },
      user: provider,
      overrideAccess: false,
    })
  })

  afterAll(async () => {
    await payload.delete({ collection: 'media', where: { alt: { equals: 'media storage test' } } })
    await payload.delete({ collection: 'users', where: { email: { equals: PROVIDER_EMAIL } } })
  })

  it('stores an upload in vimu-public/media/ and nothing on local disk', async () => {
    expect(await objectExists(`media/${media.filename}`)).toBe(true)
    expect(existsSync(path.resolve(process.cwd(), 'media', media.filename!))).toBe(false)
  })

  it('points the URL at the files address, not at Payload', () => {
    expect(media.url).toBe(`${filesBase}/media/${encodeURIComponent(media.filename!)}`)
  })

  it('serves the file from the files address with the media cache header', async () => {
    const response = await fetch(media.url!)

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600')
    expect(Buffer.from(await response.arrayBuffer()).equals(png)).toBe(true)
  })

  it('removes the object when the media doc is deleted', async () => {
    const extra = await payload.create({
      collection: 'media',
      data: { alt: 'media storage test' },
      file: { data: png, mimetype: 'image/png', name: 'media-store-delete.png', size: png.length },
      user: provider,
      overrideAccess: false,
    })
    const key = `media/${extra.filename}`
    expect(await objectExists(key)).toBe(true)

    await payload.delete({ collection: 'media', id: extra.id, user: provider, overrideAccess: false })

    expect(await objectExists(key)).toBe(false)
  })
})
