import { randomUUID } from 'node:crypto'
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import type { Endpoint, PayloadRequest } from 'payload'

import { mayUploadScan } from '../access/scans'
import type { Scan, Valuable } from '../payload-types'
import { INCOMING_PREFIX, PRIVATE_BUCKET, storeClient } from './storage'

/** Valuables of these subtypes have no Scan (GLOSSARY.md: Scan). */
export const SUBTYPES_WITHOUT_SCAN: ReadonlyArray<NonNullable<Valuable['subtype']>> = ['AUDIO', 'MOVIE']

export const hasScan = (subtype: Valuable['subtype'] | undefined): boolean =>
  !subtype || !SUBTYPES_WITHOUT_SCAN.includes(subtype)

/** Upload links are valid this long (scan-storage-spec §3.4). */
export const UPLOAD_LINK_SECONDS = 15 * 60

type Rendition = NonNullable<NonNullable<Scan['pending']>['rendition']>

/**
 * What may be uploaded per Rendition, checked when the link is signed
 * (scan-storage-spec §3.6). Only the Game asset so far; Source and the admin
 * Preview replacement come with later tickets.
 */
export const UPLOAD_RULES: Partial<Record<Rendition, { extension: string; maxBytes: number }>> = {
  'game-asset': { extension: '.glb', maxBytes: 500 * 1024 * 1024 },
}

/**
 * The upload id names the incoming object and carries the Scan and Rendition it
 * was signed for. Only Payload's key can write into `incoming/`, so an object
 * at `incoming/<uploadId>` proves the server signed exactly that id: commit
 * needs no stored state.
 */
const UPLOAD_ID = /^([A-Za-z0-9]+)\.([a-z-]+)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

const newUploadId = (scanId: string, rendition: Rendition) => `${scanId}.${rendition}.${randomUUID()}`

export const parseUploadId = (uploadId: unknown): { scanId: string; rendition: Rendition } | null => {
  if (typeof uploadId !== 'string') return null
  const match = UPLOAD_ID.exec(uploadId)
  if (!match || !UPLOAD_RULES[match[2] as Rendition]) return null
  return { scanId: match[1], rendition: match[2] as Rendition }
}

export const incomingKey = (uploadId: string) => `${INCOMING_PREFIX}/${uploadId}`

const fail = (status: number, code: string, message: string) =>
  Response.json({ errors: [{ message, code }] }, { status })

const forbidden = () => fail(403, 'forbidden', 'You are not allowed to upload a Scan for this Valuable.')

const readBody = async (req: PayloadRequest): Promise<Record<string, unknown> | null> => {
  try {
    const body = await req.json?.()
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const toId = (value: unknown): string | undefined => {
  if (!value) return undefined
  if (typeof value === 'object') return String((value as { id: string | number }).id)
  return String(value)
}

/** Finds a document by id without throwing on ids the database can't parse. */
const findById = async <T extends 'scans' | 'valuables'>(req: PayloadRequest, collection: T, id: string) => {
  try {
    const found = await req.payload.find({
      collection,
      where: { id: { equals: id } },
      limit: 1,
      depth: 0,
      overrideAccess: true,
    })
    return found.docs[0] ?? null
  } catch {
    return null
  }
}

const findScanIdOf = async (req: PayloadRequest, valuableId: string | number) => {
  const found = await req.payload.find({
    collection: 'scans',
    where: { valuable: { equals: valuableId } },
    limit: 1,
    depth: 0,
    overrideAccess: true,
  })
  return found.docs[0]?.id ?? null
}

/** The Valuable's Scan, created and linked on the first upload request (spec §3.3). */
const ensureScan = async (req: PayloadRequest, valuable: Valuable): Promise<string> => {
  let scanId = await findScanIdOf(req, valuable.id)
  if (!scanId) {
    try {
      const created = await req.payload.create({
        collection: 'scans',
        data: { valuable: valuable.id },
        depth: 0,
        overrideAccess: true,
      })
      scanId = created.id
    } catch (error) {
      // Two first requests at once: the unique index lets only one create win.
      scanId = await findScanIdOf(req, valuable.id)
      if (!scanId) throw error
    }
  }

  if (toId(valuable.scan) !== String(scanId)) {
    await req.payload.update({
      collection: 'valuables',
      id: valuable.id,
      data: { scan: scanId },
      depth: 0,
      overrideAccess: true,
    })
  }
  return String(scanId)
}

/**
 * `POST /api/scans/upload-url` with `{ valuableId, rendition, filename, size }`.
 * Returns `{ uploadId, url, expiresAt, scanId }`: one presigned `PUT` into
 * `vimu-private/incoming/<uploadId>` with the size signed. The browser sends
 * the file there; Payload never sees the bytes.
 */
export const uploadUrlEndpoint: Endpoint = {
  path: '/upload-url',
  method: 'post',
  handler: async (req) => {
    const role = req.user?.role
    if (role !== 'admin' && role !== 'provider') return forbidden()

    const body = await readBody(req)
    const { valuableId, rendition, filename, size } = body ?? {}
    if (typeof valuableId !== 'string' && typeof valuableId !== 'number') {
      return fail(400, 'invalid_request', 'valuableId is required.')
    }

    const valuable = (await findById(req, 'valuables', String(valuableId))) as Valuable | null
    if (!valuable) return fail(404, 'not_found', 'No Valuable with this id.')
    if (!(await mayUploadScan(req, valuable.id))) return forbidden()
    if (!hasScan(valuable.subtype)) {
      return fail(400, 'no_scan', `${valuable.subtype} Valuables have no Scan.`)
    }

    const rule = typeof rendition === 'string' ? UPLOAD_RULES[rendition as Rendition] : undefined
    if (!rule) return fail(400, 'unsupported_rendition', 'Only a Game asset can be uploaded.')
    if (typeof filename !== 'string' || !filename.toLowerCase().endsWith(rule.extension)) {
      return fail(400, 'wrong_type', `The file must be a ${rule.extension} file.`)
    }
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
      return fail(400, 'invalid_request', 'size must be the file size in bytes.')
    }
    if (size > rule.maxBytes) {
      return fail(400, 'too_large', `The file is larger than ${rule.maxBytes / 1024 / 1024} MB.`)
    }

    const scanId = await ensureScan(req, valuable)
    const uploadId = newUploadId(scanId, rendition as Rendition)
    const url = await getSignedUrl(
      storeClient(),
      new PutObjectCommand({ Bucket: PRIVATE_BUCKET, Key: incomingKey(uploadId), ContentLength: size }),
      // Signing content-length makes the store refuse a body of any other size.
      { expiresIn: UPLOAD_LINK_SECONDS, signableHeaders: new Set(['content-length']) },
    )
    const expiresAt = new Date(Date.now() + UPLOAD_LINK_SECONDS * 1000).toISOString()

    return Response.json({ uploadId, url, expiresAt, scanId })
  },
}

const isUploaded = async (uploadId: string): Promise<boolean> => {
  try {
    await storeClient().send(new HeadObjectCommand({ Bucket: PRIVATE_BUCKET, Key: incomingKey(uploadId) }))
    return true
  } catch (error) {
    if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) {
      return false
    }
    throw error
  }
}

/**
 * `POST /api/scans/commit` with `{ uploadId }`, after the browser's `PUT`
 * finished. Records the upload as the Scan's pending one, state `queued`,
 * queues the Game asset job for the worker, and returns `{ scanId, pending }`.
 * A newer commit replaces an older pending upload; committing the same upload
 * again changes nothing.
 */
export const commitEndpoint: Endpoint = {
  path: '/commit',
  method: 'post',
  handler: async (req) => {
    const role = req.user?.role
    if (role !== 'admin' && role !== 'provider') return forbidden()

    const body = await readBody(req)
    const uploadId = body?.uploadId
    const parsed = parseUploadId(uploadId)
    if (!parsed || typeof uploadId !== 'string') {
      return fail(400, 'invalid_request', 'uploadId must be one returned by /api/scans/upload-url.')
    }

    const scan = (await findById(req, 'scans', parsed.scanId)) as Scan | null
    if (!scan) return fail(404, 'not_found', 'No Scan for this upload.')
    if (!(await mayUploadScan(req, scan.valuable))) return forbidden()

    if (scan.pending?.uploadId === uploadId) {
      return Response.json({ scanId: scan.id, pending: scan.pending })
    }

    if (!(await isUploaded(uploadId))) {
      return fail(409, 'not_uploaded', 'The file has not been uploaded yet.')
    }

    const updated = await req.payload.update({
      collection: 'scans',
      id: scan.id,
      data: {
        pending: {
          uploadId,
          rendition: parsed.rendition,
          state: 'queued',
          step: null,
          startedAt: null,
          warnings: [],
          problems: [],
        },
      },
      depth: 0,
      overrideAccess: true,
    })

    await req.payload.jobs.queue({
      task: 'processGameAsset',
      input: { scanId: String(updated.id), uploadId },
      queue: 'scans',
    })

    return Response.json({ scanId: updated.id, pending: updated.pending })
  },
}
