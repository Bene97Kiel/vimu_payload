import type { Payload } from 'payload'
import { S3Client, type S3ClientConfig } from '@aws-sdk/client-s3'
import { s3Storage } from '@payloadcms/storage-s3'

/** Public bucket: Previews, Posters and ordinary images (scan-storage-spec §3.2). */
export const PUBLIC_BUCKET = 'vimu-public'
/** Key prefix of ordinary images in `vimu-public`. */
export const MEDIA_PREFIX = 'media'
/** Private bucket: Game assets, Sources and browser uploads (scan-storage-spec §3.2). */
export const PRIVATE_BUCKET = 'vimu-private'
/** Key prefix of browser uploads in `vimu-private`. Garage deletes them after 2 days. */
export const INCOMING_PREFIX = 'incoming'

const STORE_ENV = [
  'S3_ENDPOINT',
  'S3_PUBLIC_BASE_URL',
  'S3_REGION',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
] as const

/**
 * Public URL of an object in `vimu-public`, on the files address
 * (`S3_PUBLIC_BASE_URL`). Each path segment is URL-encoded, because Payload
 * keeps spaces and other characters in filenames.
 */
export const publicFileUrl = (key: string): string => {
  const base = (process.env.S3_PUBLIC_BASE_URL ?? '').replace(/\/+$/, '')
  return `${base}/${key.split('/').map(encodeURIComponent).join('/')}`
}

/** S3 client settings shared by the `media` plugin and our own Scan code. */
const storeClientConfig = (): S3ClientConfig => ({
  // Payload signs with the public S3 address and reaches it through Caddy,
  // which has that hostname as a network alias inside Docker (ADR 0001).
  endpoint: process.env.S3_ENDPOINT || '',
  region: process.env.S3_REGION || '',
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY_ID || '',
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || '',
  },
  forcePathStyle: true,
  // Garage 2.5 rejects the AWS SDK's default extra checksums (spec §3.8).
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
})

let client: S3Client | undefined

/** Payload's S3 client, for Scan files (signing uploads, checking `incoming/`). */
export const storeClient = (): S3Client => (client ??= new S3Client(storeClientConfig()))

/**
 * Stores `media` uploads (and any resized versions) in `vimu-public/media/`
 * instead of on local disk. Files are served by the files address, not by
 * Payload (`disablePayloadAccessControl`), so a media doc's `url` points there.
 *
 * Images still pass through Payload on upload (no `clientUploads`): they are
 * small and Payload resizes them with sharp. Scans don't use this plugin
 * (ADR 0002).
 */
export const mediaStorage = () =>
  s3Storage({
    bucket: PUBLIC_BUCKET,
    collections: {
      media: {
        prefix: MEDIA_PREFIX,
        disablePayloadAccessControl: true,
        generateFileURL: ({ filename, prefix }) =>
          publicFileUrl(`${prefix || MEDIA_PREFIX}/${filename}`),
      },
    },
    config: storeClientConfig(),
  })

/**
 * Config is also loaded where no store exists (type generation, `next build`),
 * so missing settings don't stop startup; they are reported here instead.
 */
export const warnIfStoreUnconfigured = (payload: Payload): void => {
  const missing = STORE_ENV.filter((name) => !process.env[name])
  if (missing.length > 0) {
    payload.logger.error(
      `Media uploads will fail: ${missing.join(', ')} not set. See .env.example and architecture/ARCHITECTURE.md §4.1.`,
    )
  }
}
