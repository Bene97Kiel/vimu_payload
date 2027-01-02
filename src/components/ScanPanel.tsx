'use client'

import { Button, useAuth, useConfig, useDocumentInfo } from '@payloadcms/ui'
import React, { useCallback, useEffect, useRef, useState } from 'react'

import type { Scan, User } from '../payload-types'

type Pending = NonNullable<Scan['pending']>

const STATE_LABELS: Record<NonNullable<Pending['state']>, string> = {
  queued: 'Queued',
  processing: 'Processing',
  failed: 'Failed',
}

/** The Game asset job's steps (`src/jobs/processGameAsset.ts`). */
const STEP_LABELS: Record<string, string> = {
  download: 'downloading the file',
  validate: 'checking the file',
  copy: 'copying the file',
  preview: 'generating the Preview',
  poster: 'rendering the Poster',
  switch: 'going live',
}

/** While an upload is queued or processing, the panel reloads the Scan this often. */
const REFRESH_MS = 5000

const formatBytes = (bytes?: number | null) => {
  if (!bytes) return '—'
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

const formatTriangles = (triangles?: number | null) =>
  triangles ? `, ${triangles.toLocaleString('en-US')} triangles` : ''

const errorMessage = async (response: Response) => {
  const body = await response.json().catch(() => null)
  return body?.errors?.[0]?.message ?? `Request failed (${response.status}).`
}

/** PUTs the file to the presigned link, reporting progress (0–1). Resolves on success. */
const putFile = (url: string, file: File, onProgress: (fraction: number) => void) =>
  new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', url)
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total)
    }
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new Error(`The store refused the upload (${xhr.status}).`))
    xhr.onerror = () => reject(new Error('The upload failed. Check your connection and try again.'))
    xhr.send(file)
  })

type Upload =
  | { phase: 'idle' }
  | { phase: 'uploading'; progress: number }
  | { phase: 'committing' }
  | { phase: 'error'; message: string }

const box: React.CSSProperties = {
  border: '1px solid var(--theme-elevation-150)',
  borderRadius: 'var(--style-radius-m)',
  padding: 'calc(var(--base) * 0.8)',
  marginBottom: 'var(--base)',
}

/**
 * The Scan panel on a Valuable's edit view (scan-storage-spec §3.7): the live
 * Renditions, the pending upload, and an upload for the Game asset. The file
 * goes straight from the browser to the store (`incoming/`), never through
 * Payload. Hidden for AUDIO and MOVIE by the field's condition.
 */
export const ScanPanel: React.FC = () => {
  const { id } = useDocumentInfo()
  const { user } = useAuth<User>()
  const {
    config: {
      routes: { api },
    },
  } = useConfig()

  const [scan, setScan] = useState<Scan | null>(null)
  const [file, setFile] = useState<File | null>(null)
  const [upload, setUpload] = useState<Upload>({ phase: 'idle' })
  const inputRef = useRef<HTMLInputElement>(null)

  const canUpload = user?.role === 'admin' || user?.role === 'provider'

  // Bumping this reloads the Scan.
  const [reloads, setReloads] = useState(0)
  const reload = useCallback(() => setReloads((count) => count + 1), [])

  useEffect(() => {
    if (!id) return
    let cancelled = false
    fetch(`${api}/scans?where[valuable][equals]=${id}&depth=0&limit=1`, { credentials: 'include' })
      .then((response) => (response.ok ? response.json() : null))
      .then((body) => {
        if (!cancelled && body) setScan((body.docs?.[0] as Scan | undefined) ?? null)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [api, id, reloads])

  const pendingState = scan?.pending?.state
  useEffect(() => {
    if (pendingState !== 'queued' && pendingState !== 'processing') return
    const timer = setInterval(reload, REFRESH_MS)
    return () => clearInterval(timer)
  }, [pendingState, reload])

  const startUpload = async () => {
    if (!file || !id) return
    try {
      setUpload({ phase: 'uploading', progress: 0 })
      const linkResponse = await fetch(`${api}/scans/upload-url`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ valuableId: id, rendition: 'game-asset', filename: file.name, size: file.size }),
      })
      if (!linkResponse.ok) throw new Error(await errorMessage(linkResponse))
      const { uploadId, url } = await linkResponse.json()

      await putFile(url, file, (progress) => setUpload({ phase: 'uploading', progress }))

      setUpload({ phase: 'committing' })
      const commitResponse = await fetch(`${api}/scans/commit`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadId }),
      })
      if (!commitResponse.ok) throw new Error(await errorMessage(commitResponse))

      setFile(null)
      if (inputRef.current) inputRef.current.value = ''
      setUpload({ phase: 'idle' })
      reload()
    } catch (error) {
      setUpload({ phase: 'error', message: (error as Error).message })
    }
  }

  const busy = upload.phase === 'uploading' || upload.phase === 'committing'
  const pending = scan?.pending
  const gameAsset = scan?.gameAsset
  const preview = scan?.preview
  const poster = scan?.poster
  const hasLive = Boolean(gameAsset?.key || preview?.key || poster?.key)

  return (
    <div className="field-type scan-panel" data-testid="scan-panel" style={{ marginBottom: 'var(--base)' }}>
      <h3 style={{ marginBottom: 'calc(var(--base) * 0.5)' }}>Scan</h3>

      {!id ? (
        <p>Save the Valuable first, then upload its Scan here.</p>
      ) : (
        <>
          <div style={box} data-testid="scan-live">
            <strong>Live</strong>
            {hasLive ? (
              <ul style={{ margin: 0 }}>
                {gameAsset?.key && (
                  <li>
                    Game asset: {formatBytes(gameAsset.size)}
                    {formatTriangles(gameAsset.triangles)}
                    {gameAsset.sha256 ? `, sha256 ${gameAsset.sha256.slice(0, 12)}…` : ''}
                  </li>
                )}
                {preview?.key && (
                  <li>
                    Preview: {formatBytes(preview.size)}
                    {formatTriangles(preview.triangles)}
                    {preview.url && (
                      <>
                        {' '}
                        (
                        <a href={preview.url} target="_blank" rel="noreferrer" data-testid="scan-preview-link">
                          download .glb
                        </a>
                        )
                      </>
                    )}
                  </li>
                )}
                {poster?.key && (
                  <li>
                    Poster
                    {poster.url && (
                      <div style={{ marginTop: 'calc(var(--base) * 0.25)' }}>
                        <a href={poster.url} target="_blank" rel="noreferrer" data-testid="scan-poster-link">
                          {/* eslint-disable-next-line @next/next/no-img-element -- a file on the files address, not a Next image */}
                          <img
                            src={poster.url}
                            alt="Poster of the live Scan"
                            width={160}
                            height={160}
                            style={{ display: 'block', border: '1px solid var(--theme-elevation-150)' }}
                          />
                        </a>
                      </div>
                    )}
                  </li>
                )}
              </ul>
            ) : (
              <p style={{ margin: 0 }}>Nothing live yet.</p>
            )}
          </div>

          <div style={box} data-testid="scan-pending">
            <strong>Pending</strong>
            {pending?.state ? (
              <>
                <p style={{ margin: 0 }} data-testid="scan-pending-state">
                  {STATE_LABELS[pending.state]}
                  {pending.step ? `: ${STEP_LABELS[pending.step] ?? pending.step}` : ''}
                </p>
                {pending.warnings?.map((warning) => (
                  <p key={warning.id ?? warning.message} style={{ margin: 0 }}>
                    Warning: {warning.message}
                  </p>
                ))}
                {pending.problems?.map((problem) => (
                  <p key={problem.id ?? problem.message} style={{ margin: 0, color: 'var(--theme-error-500)' }}>
                    {problem.message}
                    {problem.hint ? ` ${problem.hint}` : ''}
                  </p>
                ))}
              </>
            ) : (
              <p style={{ margin: 0 }}>No upload pending.</p>
            )}
          </div>

          {canUpload && (
            <div style={box}>
              <label htmlFor="scan-game-asset">
                <strong>Upload a Game asset</strong> (.glb, up to 500 MB)
              </label>
              <div style={{ display: 'flex', gap: 'var(--base)', alignItems: 'center', flexWrap: 'wrap' }}>
                <input
                  ref={inputRef}
                  id="scan-game-asset"
                  type="file"
                  accept=".glb,model/gltf-binary"
                  disabled={busy}
                  onChange={(event) => {
                    setFile(event.target.files?.[0] ?? null)
                    setUpload({ phase: 'idle' })
                  }}
                />
                <Button buttonStyle="secondary" size="small" margin={false} disabled={!file || busy} onClick={startUpload}>
                  Upload
                </Button>
              </div>
              {upload.phase === 'uploading' && (
                <div>
                  <progress
                    value={upload.progress}
                    max={1}
                    style={{ width: '100%' }}
                    aria-label="Upload progress"
                  />
                  <span>{Math.round(upload.progress * 100)} %</span>
                </div>
              )}
              {upload.phase === 'committing' && <p style={{ margin: 0 }}>Finishing upload…</p>}
              {upload.phase === 'error' && (
                <p role="alert" style={{ margin: 0, color: 'var(--theme-error-500)' }}>
                  {upload.message}
                </p>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}
