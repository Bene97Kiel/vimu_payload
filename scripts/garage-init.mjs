// One-shot setup of the Garage store through its admin API (v2). Safe to run again.
// Runs in the `garage-init` compose service; the Garage image has no shell.
// Sets up: Payload's S3 key (imported from .env, read + write only), both buckets,
// website access on vimu-public, CORS and lifecycle rules (scan-storage-spec §3.2).

const ADMIN = process.env.GARAGE_ADMIN_URL ?? 'http://garage:3903'
const env = (name) => {
  const v = process.env[name]
  if (!v) throw new Error(`${name} is not set`)
  return v
}
const token = env('GARAGE_ADMIN_TOKEN')
const keyId = env('S3_ACCESS_KEY_ID')
const secret = env('S3_SECRET_ACCESS_KEY')
const adminOrigin = env('NEXT_PUBLIC_SERVER_URL').replace(/\/$/, '')

async function api(method, path, body) {
  const res = await fetch(ADMIN + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`)
  return text ? JSON.parse(text) : {}
}

async function waitForGarage() {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(ADMIN + '/health')).ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error('Garage admin API did not become healthy within 60 s')
}

async function ensureKey() {
  const key = await api('GET', `/v2/GetKeyInfo?id=${encodeURIComponent(keyId)}&showSecretKey=true`)
  if (!key) {
    await api('POST', '/v2/ImportKey', { accessKeyId: keyId, secretAccessKey: secret, name: 'payload' })
    console.log(`key ${keyId}: imported`)
  } else if (key.secretAccessKey !== secret) {
    // Garage can't change a key's secret; refuse instead of silently keeping the old one.
    throw new Error(`key ${keyId} exists with a different secret; delete it with "garage key delete" first`)
  } else {
    console.log(`key ${keyId}: exists`)
  }
  // Object read/write only: never allowed to create buckets.
  await api('POST', `/v2/UpdateKey?id=${encodeURIComponent(keyId)}`, { deny: { createBucket: true } })
}

async function ensureBucket(name, settings) {
  let bucket = await api('GET', `/v2/GetBucketInfo?globalAlias=${name}`)
  if (!bucket) {
    bucket = await api('POST', '/v2/CreateBucket', { globalAlias: name })
    console.log(`bucket ${name}: created`)
  } else {
    console.log(`bucket ${name}: exists`)
  }
  await api('POST', '/v2/AllowBucketKey', {
    bucketId: bucket.id,
    accessKeyId: keyId,
    permissions: { read: true, write: true, owner: false },
  })
  // Owner rights may only come from a previous manual grant; take them away again.
  await api('POST', '/v2/DenyBucketKey', {
    bucketId: bucket.id,
    accessKeyId: keyId,
    permissions: { read: false, write: false, owner: true },
  })
  await api('POST', `/v2/UpdateBucket?id=${bucket.id}`, settings)
  console.log(`bucket ${name}: key read+write, website ${settings.websiteAccess.enabled ? 'on' : 'off'}, CORS and lifecycle applied`)
}

const abortMultipart = { ID: 'abort-multipart-1d', Status: 'Enabled', AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 } }

await waitForGarage()
await ensureKey()
await ensureBucket('vimu-public', {
  websiteAccess: { enabled: true, indexDocument: 'index.html' },
  corsRules: [
    {
      AllowedOrigin: ['*'],
      AllowedMethod: ['GET', 'HEAD'],
      AllowedHeader: ['*'],
      ExposeHeader: ['Content-Length', 'Content-Range', 'ETag'],
    },
  ],
  lifecycleRules: [abortMultipart],
})
await ensureBucket('vimu-private', {
  websiteAccess: { enabled: false },
  corsRules: [
    {
      AllowedOrigin: [adminOrigin],
      AllowedMethod: ['PUT'],
      AllowedHeader: ['content-type', 'if-none-match'],
    },
  ],
  lifecycleRules: [
    { ID: 'expire-incoming-2d', Status: 'Enabled', Filter: { Prefix: 'incoming/' }, Expiration: { Days: 2 } },
    abortMultipart,
  ],
})
console.log('garage-init: store ready')
