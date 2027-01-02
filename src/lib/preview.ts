import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { type Document, NodeIO, Primitive } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
import { dedup, draco, prune, textureCompress } from '@gltf-transform/functions'
import draco3d from 'draco3dgltf'
import sharp from 'sharp'

/** Triangles a Preview aims for (scan-storage-spec §3.5 step 4; budget from #14). */
export const PREVIEW_TRIANGLES = 50_000
/** Largest side of a Preview texture, in pixels. */
export const PREVIEW_TEXTURE_SIZE = 2048
const JPEG_QUALITY = 85

/** gltfpack's `-si` ratio: the Preview budget over the source's triangles, never above 1. */
export const simplifyRatio = (sourceTriangles: number): number =>
  Math.min(1, PREVIEW_TRIANGLES / sourceTriangles)

/** The native gltfpack binary: `GLTFPACK_PATH`, or `gltfpack` on the PATH. */
export const gltfpackPath = (): string => process.env.GLTFPACK_PATH || 'gltfpack'

const runGltfpack = (args: string[]) =>
  new Promise<void>((resolve, reject) => {
    const binary = gltfpackPath()
    const child = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4000)
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      reject(
        error.code === 'ENOENT'
          ? new Error(
              `gltfpack not found at "${binary}". Put the native gltfpack binary on the PATH or set GLTFPACK_PATH (ARCHITECTURE.md §3.9).`,
            )
          : error,
      )
    })
    child.on('close', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`gltfpack failed (${signal ?? `exit code ${code}`}): ${stderr.trim()}`))
    })
  })

let dracoEncoder: Promise<unknown> | undefined

const nodeIO = async () =>
  new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ 'draco3d.encoder': await (dracoEncoder ??= draco3d.createEncoderModule()) })

const countTriangles = (document: Document) => {
  let triangles = 0
  for (const mesh of document.getRoot().listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      const vertices = (primitive.getIndices() ?? primitive.getAttribute('POSITION'))?.getCount() ?? 0
      const mode = primitive.getMode()
      if (mode === Primitive.Mode.TRIANGLES) triangles += Math.floor(vertices / 3)
      else if (mode === Primitive.Mode.TRIANGLE_STRIP || mode === Primitive.Mode.TRIANGLE_FAN) {
        triangles += Math.max(0, vertices - 2)
      }
    }
  }
  return triangles
}

/**
 * Builds the Preview from the Game asset as uploaded (scan-storage-spec §3.5
 * step 4, recipe from #18): gltfpack simplifies to about 50k triangles in
 * permissive mode, keeping the export's own normals (no weld, no regenerated
 * normals), and without quantization, so Draco decides the compression. Then
 * the base colour becomes a JPEG of at most 2048² (quality 85), other textures
 * are only scaled down to fit 2048² in their own format, and the geometry is
 * Draco-compressed.
 *
 * `sourceTriangles` must be more than 0. Writes `output` and returns its
 * triangles and size in bytes.
 */
export const generatePreview = async ({
  gameAsset,
  output,
  sourceTriangles,
  workDir,
}: {
  gameAsset: string
  output: string
  sourceTriangles: number
  workDir: string
}): Promise<{ triangles: number; size: number }> => {
  const simplified = path.join(workDir, 'preview-simplified.glb')
  await runGltfpack([
    '-i',
    gameAsset,
    '-o',
    simplified,
    '-si',
    String(simplifyRatio(sourceTriangles)),
    '-sp',
    '-noq',
  ])

  const io = await nodeIO()
  const document = await io.read(simplified)
  const limit: [number, number] = [PREVIEW_TEXTURE_SIZE, PREVIEW_TEXTURE_SIZE]
  await document.transform(
    textureCompress({
      encoder: sharp,
      slots: /^baseColorTexture$/,
      targetFormat: 'jpeg',
      resize: limit,
      quality: JPEG_QUALITY,
    }),
    textureCompress({ encoder: sharp, slots: /^(?!baseColorTexture$)/, resize: limit }),
    prune(),
    dedup(),
    draco({ method: 'edgebreaker' }),
  )
  // Draco is applied when writing, so the document still holds the real indices.
  const triangles = countTriangles(document)
  await io.write(output, document)
  return { triangles, size: (await stat(output)).size }
}
