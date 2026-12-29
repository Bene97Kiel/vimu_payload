import type { Payload } from 'payload'
import { s3Storage } from '@payloadcms/storage-s3'

/** Public bucket: Previews, Posters and ordinary images (scan-storage-spec §3.2). */
export const PUBLIC_BUCKET = 'vimu-public'
/** Key prefix of ordinary images in `vimu-public`. */
export const MEDIA_PREFIX = 'media'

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
    config: {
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
    },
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
