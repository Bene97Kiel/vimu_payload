// One-off for #29: copies the files of existing media docs from the old local
// media folder into vimu-public/media/, and records the `media` prefix on each
// doc so URLs and deletes point at the right key. Safe to run again.
//
// Run after `docker compose up -d garage garage-init caddy`:
//   MEDIA_DIR=./media npx payload run scripts/upload-local-media.ts
// Afterwards the local media folder is no longer used and can be deleted.
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { getPayload } from 'payload'

import config from '../src/payload.config'
import { MEDIA_PREFIX, PUBLIC_BUCKET } from '../src/lib/storage'

const mediaDir = path.resolve(process.env.MEDIA_DIR ?? 'media')
if (!existsSync(mediaDir)) throw new Error(`No media folder at ${mediaDir}. Set MEDIA_DIR.`)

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

const payload = await getPayload({ config })
const { docs } = await payload.find({
  collection: 'media',
  depth: 0,
  pagination: false,
  overrideAccess: true,
})

let uploaded = 0
const missing: string[] = []

type StoredFile = { filename?: string | null; mimeType?: string | null }

for (const doc of docs) {
  // `media` has no image sizes configured today, so `sizes` isn't in the generated type.
  const sizes = (doc as { sizes?: Record<string, StoredFile | null> }).sizes ?? {}
  const files: Array<{ filename: string; mimeType?: string | null }> = [
    { filename: doc.filename ?? '', mimeType: doc.mimeType },
    ...Object.values(sizes).map((size) => ({
      filename: size?.filename ?? '',
      mimeType: size?.mimeType,
    })),
  ].filter((file) => file.filename)

  let complete = true
  for (const file of files) {
    const localPath = path.join(mediaDir, file.filename)
    if (!existsSync(localPath)) {
      missing.push(`${doc.id} ${file.filename}`)
      complete = false
      continue
    }
    await s3.send(
      new PutObjectCommand({
        Bucket: PUBLIC_BUCKET,
        Key: `${MEDIA_PREFIX}/${file.filename}`,
        Body: readFileSync(localPath),
        ContentType: file.mimeType ?? undefined,
      }),
    )
    uploaded += 1
  }

  if (complete && doc.prefix !== MEDIA_PREFIX) {
    await payload.update({
      collection: 'media',
      id: doc.id,
      data: { prefix: MEDIA_PREFIX },
      overrideAccess: true,
    })
  }
}

payload.logger.info(`Uploaded ${uploaded} files for ${docs.length} media docs from ${mediaDir}.`)
if (missing.length > 0) {
  payload.logger.warn(`No local file for:\n  ${missing.join('\n  ')}`)
  process.exitCode = 1
}
process.exit()
