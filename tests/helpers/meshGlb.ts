import { Document, NodeIO } from '@gltf-transform/core'
import sharp from 'sharp'

export type MeshGlbOptions = {
  /** Rings and segments of the UV sphere: it has `rings × segments × 2` triangles. */
  rings?: number
  segments?: number
  /** Size of the base colour texture, in pixels. */
  texture?: [number, number]
  /** Changes the colour and the radius, so different seeds give different files. */
  seed?: number
}

export const meshTriangles = ({ rings = 16, segments = 32 }: MeshGlbOptions = {}) => rings * segments * 2

/**
 * A GLB like a small Scan: one UV sphere with positions, normals, texture
 * coordinates, indices and a PNG base colour texture.
 */
export const meshGlb = async ({
  rings = 16,
  segments = 32,
  texture = [64, 64],
  seed = 1,
}: MeshGlbOptions = {}): Promise<Buffer> => {
  const radius = 0.5 + seed / 1000
  const vertices = (rings + 1) * (segments + 1)
  const positions = new Float32Array(vertices * 3)
  const normals = new Float32Array(vertices * 3)
  const uvs = new Float32Array(vertices * 2)
  for (let ring = 0, v = 0; ring <= rings; ring++) {
    const theta = (ring / rings) * Math.PI
    for (let segment = 0; segment <= segments; segment++, v++) {
      const phi = (segment / segments) * Math.PI * 2
      const normal = [Math.sin(theta) * Math.cos(phi), Math.cos(theta), Math.sin(theta) * Math.sin(phi)]
      normals.set(normal, v * 3)
      positions.set(
        normal.map((n) => n * radius),
        v * 3,
      )
      uvs.set([segment / segments, ring / rings], v * 2)
    }
  }
  const indices = new Uint32Array(rings * segments * 6)
  for (let ring = 0, i = 0; ring < rings; ring++) {
    for (let segment = 0; segment < segments; segment++) {
      const a = ring * (segments + 1) + segment
      const b = a + segments + 1
      indices.set([a, b, a + 1, b, b + 1, a + 1], i)
      i += 6
    }
  }

  // A gradient: the Preview's prune() would fold a single-colour texture into the material.
  const [width, height] = texture
  const pixels = Buffer.alloc(width * height * 3)
  for (let y = 0, p = 0; y < height; y++) {
    for (let x = 0; x < width; x++, p += 3) {
      pixels[p] = Math.floor((x / width) * 255)
      pixels[p + 1] = Math.floor((y / height) * 255)
      pixels[p + 2] = (seed * 67) % 256
    }
  }
  const png = await sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer()

  const document = new Document()
  const buffer = document.createBuffer()
  const accessor = (type: 'VEC3' | 'VEC2' | 'SCALAR', array: Float32Array | Uint32Array) =>
    document.createAccessor().setType(type).setArray(array).setBuffer(buffer)
  const material = document
    .createMaterial('statue')
    .setBaseColorTexture(document.createTexture('base colour').setImage(png).setMimeType('image/png'))
  const primitive = document
    .createPrimitive()
    .setAttribute('POSITION', accessor('VEC3', positions))
    .setAttribute('NORMAL', accessor('VEC3', normals))
    .setAttribute('TEXCOORD_0', accessor('VEC2', uvs))
    .setIndices(accessor('SCALAR', indices))
    .setMaterial(material)
  const node = document.createNode('statue').setMesh(document.createMesh('statue').addPrimitive(primitive))
  document.createScene('scene').addChild(node)
  return Buffer.from(await new NodeIO().writeBinary(document))
}
