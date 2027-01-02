import { open } from 'node:fs/promises'

/** A file problem, as shown to the Provider in the Scan panel (scan-storage-spec §3.7). */
export type FileProblem = { message: string; hint: string }

const MAGIC = 0x46546c67 // "glTF"
const JSON_CHUNK = 0x4e4f534a // "JSON"
const HEADER_BYTES = 12
const CHUNK_HEADER_BYTES = 8

const EXPORT_AGAIN = 'Export the Scan again as a .glb file and upload it once more.'

/**
 * Checks that a file is a GLB (binary glTF 2.0): the header, its declared
 * length, and a readable JSON chunk with an `asset` block. Returns the problem,
 * or null. The Game asset limits (triangles, textures, extensions) are checked
 * separately (#33); the job rejects a GLB without triangles (`glbTriangles`).
 */
export const checkGlb = async (path: string): Promise<FileProblem | null> => {
  const file = await open(path, 'r')
  try {
    const { size } = await file.stat()
    const header = Buffer.alloc(HEADER_BYTES + CHUNK_HEADER_BYTES)
    const { bytesRead } = await file.read(header, 0, header.length, 0)

    if (bytesRead < HEADER_BYTES || header.readUInt32LE(0) !== MAGIC) {
      return {
        message: 'The file is not a GLB (binary glTF).',
        hint: 'Export the Scan as glTF binary (.glb). Renaming a .gltf, .obj or .fbx file to .glb does not work.',
      }
    }
    const version = header.readUInt32LE(4)
    if (version !== 2) {
      return {
        message: `The GLB uses glTF version ${version}; only glTF 2.0 is supported.`,
        hint: 'Export the Scan as glTF 2.0 binary (.glb).',
      }
    }
    const declared = header.readUInt32LE(8)
    if (declared !== size) {
      return {
        message: `The GLB is damaged: its header says ${declared} bytes, but the file has ${size}.`,
        hint: EXPORT_AGAIN,
      }
    }

    const jsonLength = bytesRead >= header.length ? header.readUInt32LE(12) : 0
    const jsonType = bytesRead >= header.length ? header.readUInt32LE(16) : 0
    const jsonEnd = HEADER_BYTES + CHUNK_HEADER_BYTES + jsonLength
    if (jsonType !== JSON_CHUNK || jsonLength === 0 || jsonEnd > size) {
      return { message: 'The GLB is damaged: it has no readable JSON chunk.', hint: EXPORT_AGAIN }
    }

    const json = Buffer.alloc(jsonLength)
    await file.read(json, 0, jsonLength, HEADER_BYTES + CHUNK_HEADER_BYTES)
    let gltf: unknown
    try {
      gltf = JSON.parse(json.toString('utf8'))
    } catch {
      return { message: 'The GLB is damaged: its JSON chunk is not valid JSON.', hint: EXPORT_AGAIN }
    }
    if (typeof (gltf as { asset?: { version?: unknown } })?.asset?.version !== 'string') {
      return { message: 'The GLB has no asset version in its JSON chunk.', hint: EXPORT_AGAIN }
    }
    return null
  } finally {
    await file.close()
  }
}

type GltfJson = {
  accessors?: { count?: number }[]
  meshes?: { primitives?: { mode?: number; indices?: number; attributes?: { POSITION?: number } }[] }[]
}

// glTF primitive modes that draw triangles.
const TRIANGLES = 4
const TRIANGLE_STRIP = 5
const TRIANGLE_FAN = 6

/**
 * Triangles in a GLB's meshes, counted from its JSON chunk without reading the
 * binary data: each mesh once, whatever number of nodes use it. Points and
 * lines count as none. Call it only on a file `checkGlb` accepted.
 */
export const glbTriangles = async (path: string): Promise<number> => {
  const file = await open(path, 'r')
  let gltf: GltfJson
  try {
    const head = Buffer.alloc(CHUNK_HEADER_BYTES)
    await file.read(head, 0, CHUNK_HEADER_BYTES, HEADER_BYTES)
    const json = Buffer.alloc(head.readUInt32LE(0))
    await file.read(json, 0, json.length, HEADER_BYTES + CHUNK_HEADER_BYTES)
    gltf = JSON.parse(json.toString('utf8'))
  } finally {
    await file.close()
  }

  const countOf = (accessor: number | undefined) =>
    accessor === undefined ? 0 : (gltf.accessors?.[accessor]?.count ?? 0)
  let triangles = 0
  for (const mesh of gltf.meshes ?? []) {
    for (const primitive of mesh.primitives ?? []) {
      const mode = primitive.mode ?? TRIANGLES
      const vertices =
        primitive.indices !== undefined ? countOf(primitive.indices) : countOf(primitive.attributes?.POSITION)
      if (mode === TRIANGLES) triangles += Math.floor(vertices / 3)
      else if (mode === TRIANGLE_STRIP || mode === TRIANGLE_FAN) triangles += Math.max(0, vertices - 2)
    }
  }
  return triangles
}
