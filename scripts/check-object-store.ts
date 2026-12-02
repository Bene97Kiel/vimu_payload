// End-to-end check of the object store behind Caddy (issue #28, scan-storage-spec build step 2).
// Run after `docker compose up -d garage garage-init caddy`:
//   npx tsx scripts/check-object-store.ts [path/to/file.glb]
// With a GLB path it also leaves that file at vimu-public/scans/phone-check/preview.glb for the phone check.
import 'dotenv/config'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

const env = (name: string) => {
  const v = process.env[name]
  if (!v) throw new Error(`${name} is not set in .env`)
  return v
}
const S3 = env('S3_ENDPOINT').replace(/\/$/, '')
const FILES = env('S3_PUBLIC_BASE_URL').replace(/\/$/, '')
const ADMIN_ORIGIN = env('NEXT_PUBLIC_SERVER_URL').replace(/\/$/, '')
const APP_ORIGIN = 'http://127.0.0.1:41234' // the app's WebView serves from a random 127.0.0.1 port

// The same client settings Payload will use (spec §3.8).
const s3 = new S3Client({
  endpoint: S3,
  region: env('S3_REGION'),
  forcePathStyle: true,
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
  credentials: { accessKeyId: env('S3_ACCESS_KEY_ID'), secretAccessKey: env('S3_SECRET_ACCESS_KEY') },
})

let failed = 0
async function check(name: string, fn: () => Promise<string | void>) {
  try {
    const detail = await fn()
    console.log(`PASS  ${name}${detail ? `  (${detail})` : ''}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name}\n      ${(e as Error).message}`)
  }
}
function expect(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}
const same = (a: Uint8Array, b: Uint8Array) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0

const run = Date.now().toString(36)
const body = randomBytes(64 * 1024) // stands in for a GLB
const incomingKey = `incoming/check-${run}`
const publicKey = `scans/check-${run}/preview-${run}.glb`
const mediaKey = `media/check-${run}.txt`
let presignedGet = ''

console.log(`S3 address:    ${S3}\nfiles address: ${FILES}\n`)

await check('presigned PUT into vimu-private/incoming/ (content-length signed)', async () => {
  const url = await getSignedUrl(
    s3,
    new PutObjectCommand({ Bucket: 'vimu-private', Key: incomingKey, ContentLength: body.length }),
    { expiresIn: 900, signableHeaders: new Set(['content-length']) },
  )
  expect(url.startsWith(S3), `link does not point at the S3 address: ${url}`)
  const wrongSize = await fetch(url, { method: 'PUT', body: body.subarray(1) })
  expect(wrongSize.status === 403, `a body of the wrong size got ${wrongSize.status}`)
  const res = await fetch(url, { method: 'PUT', body, headers: { origin: ADMIN_ORIGIN } })
  if (!res.ok) throw new Error(`PUT -> ${res.status} ${await res.text()}`)
  expect(res.headers.get('access-control-allow-origin') === ADMIN_ORIGIN, `no CORS for admin origin on PUT`)
  return `${res.status}, ${body.length} bytes; wrong size refused (403)`
})

await check('CORS preflight for a browser PUT from the admin origin', async () => {
  const res = await fetch(`${S3}/vimu-private/${incomingKey}`, {
    method: 'OPTIONS',
    headers: {
      origin: ADMIN_ORIGIN,
      'access-control-request-method': 'PUT',
      // Browsers send these lowercase; Garage compares header names case-sensitively.
      'access-control-request-headers': 'content-type,if-none-match',
    },
  })
  expect(res.ok, `OPTIONS -> ${res.status}`)
  expect(res.headers.get('access-control-allow-origin') === ADMIN_ORIGIN, 'wrong allow-origin')
  const other = await fetch(`${S3}/vimu-private/${incomingKey}`, {
    method: 'OPTIONS',
    headers: { origin: 'http://evil.example', 'access-control-request-method': 'PUT' },
  })
  expect(other.status === 403, `a foreign origin got ${other.status}`)
  return `${ADMIN_ORIGIN} allowed, foreign origin refused (${other.status})`
})

await check('Range GET on a presigned link through the S3 address', async () => {
  presignedGet = await getSignedUrl(s3, new GetObjectCommand({ Bucket: 'vimu-private', Key: incomingKey }), {
    expiresIn: 900,
  })
  const res = await fetch(presignedGet, { headers: { range: 'bytes=1000-1999' } })
  if (res.status !== 206) throw new Error(`expected 206, got ${res.status} ${await res.text()}`)
  expect(res.headers.get('content-range') === `bytes 1000-1999/${body.length}`, `content-range ${res.headers.get('content-range')}`)
  expect(same(new Uint8Array(await res.arrayBuffer()), body.subarray(1000, 2000)), 'range bytes differ')
  return `206, ${res.headers.get('content-range')}`
})

await check('anonymous GET on vimu-private is refused', async () => {
  const res = await fetch(`${S3}/vimu-private/${incomingKey}`)
  expect(res.status === 403, `expected 403, got ${res.status}`)
  return '403'
})

await check("Payload's key cannot create buckets", async () => {
  try {
    await s3.send(new CreateBucketCommand({ Bucket: `check-${run}` }))
  } catch (e) {
    return (e as Error).name
  }
  throw new Error('bucket creation succeeded')
})

await check('copy vimu-private/incoming/ -> vimu-public', async () => {
  await s3.send(
    new CopyObjectCommand({
      CopySource: `vimu-private/${incomingKey}`,
      Bucket: 'vimu-public',
      Key: publicKey,
      ContentType: 'model/gltf-binary',
      MetadataDirective: 'REPLACE',
    }),
  )
  return publicKey
})

await check('public GET through the files address: CORS *, immutable cache, no compression', async () => {
  const res = await fetch(`${FILES}/${publicKey}`, { headers: { origin: APP_ORIGIN, 'accept-encoding': 'gzip, br' } })
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status} ${await res.text()}`)
  expect(same(new Uint8Array(await res.arrayBuffer()), body), 'bytes differ from the upload')
  const h = res.headers
  expect(h.get('access-control-allow-origin') === '*', `allow-origin ${h.get('access-control-allow-origin')}`)
  const exposed = (h.get('access-control-expose-headers') ?? '').toLowerCase()
  for (const x of ['content-length', 'content-range', 'etag']) expect(exposed.includes(x), `${x} not exposed: ${exposed}`)
  expect(h.get('cache-control') === 'public, max-age=31536000, immutable', `cache-control ${h.get('cache-control')}`)
  expect(!h.get('content-encoding'), `content-encoding ${h.get('content-encoding')}`)
  expect(h.get('content-type') === 'model/gltf-binary', `content-type ${h.get('content-type')}`)
  return `200, ${h.get('content-type')}, cache-control: ${h.get('cache-control')}`
})

await check('Range GET and CORS preflight on the files address', async () => {
  const res = await fetch(`${FILES}/${publicKey}`, { headers: { origin: APP_ORIGIN, range: 'bytes=0-99' } })
  expect(res.status === 206, `expected 206, got ${res.status}`)
  expect(same(new Uint8Array(await res.arrayBuffer()), body.subarray(0, 100)), 'range bytes differ')
  const pre = await fetch(`${FILES}/${publicKey}`, {
    method: 'OPTIONS',
    headers: { origin: APP_ORIGIN, 'access-control-request-method': 'GET', 'access-control-request-headers': 'range' },
  })
  expect(pre.ok && pre.headers.get('access-control-allow-origin') === '*', `preflight -> ${pre.status}`)
  return `206 ${res.headers.get('content-range')}, preflight ${pre.status}`
})

await check('media/* gets a 1 h cache on the files address', async () => {
  await s3.send(new PutObjectCommand({ Bucket: 'vimu-public', Key: mediaKey, Body: 'media check', ContentType: 'text/plain' }))
  const res = await fetch(`${FILES}/${mediaKey}`)
  expect(res.status === 200 && (await res.text()) === 'media check', `GET -> ${res.status}`)
  expect(res.headers.get('cache-control') === 'public, max-age=3600', `cache-control ${res.headers.get('cache-control')}`)
  return `cache-control: ${res.headers.get('cache-control')}`
})

await check('a container on the compose network reaches the dev addresses', async () => {
  // Same signed link and public URL as above, fetched from inside Docker (as Payload and the worker will).
  const script = `
    const [signed, pub] = process.argv.slice(1)
    const a = await fetch(signed, { headers: { range: 'bytes=0-9' } })
    const b = await fetch(pub)
    // Read the bodies, or the open sockets keep node alive.
    console.log(a.status + ' ' + (await a.arrayBuffer()).byteLength + ' ' + b.status + ' ' + (await b.arrayBuffer()).byteLength)`
  let out: string
  try {
    out = execFileSync(
      'docker',
      ['compose', 'run', '--rm', '--no-deps', '-T', '--entrypoint', 'node', 'garage-init', '--input-type=module', '-e', script, presignedGet, `${FILES}/${publicKey}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
    ).trim()
  } catch (e) {
    throw new Error(`docker compose run failed: ${(e as { stderr?: string }).stderr || (e as Error).message}`)
  }
  expect(out.endsWith(`206 10 200 ${body.length}`), `presigned/public from container: ${out}`)
  return `presigned Range GET 206 (10 bytes), public GET 200 (${body.length} bytes)`
})

// Leave nothing behind except, on request, the phone-check GLB.
await Promise.allSettled([
  s3.send(new DeleteObjectCommand({ Bucket: 'vimu-private', Key: incomingKey })),
  s3.send(new DeleteObjectCommand({ Bucket: 'vimu-public', Key: publicKey })),
  s3.send(new DeleteObjectCommand({ Bucket: 'vimu-public', Key: mediaKey })),
])

const glbPath = process.argv[2]
if (glbPath) {
  await s3.send(
    new PutObjectCommand({
      Bucket: 'vimu-public',
      Key: 'scans/phone-check/preview.glb',
      Body: readFileSync(glbPath),
      ContentType: 'model/gltf-binary',
    }),
  )
  console.log(`\nPhone check GLB: ${FILES}/scans/phone-check/preview.glb`)
}

console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed')
process.exit(failed ? 1 : 0)
