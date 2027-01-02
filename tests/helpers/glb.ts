/**
 * A valid GLB with an empty scene and one binary buffer of `binBytes` (a
 * multiple of 4) filled with `fill`, so different fills give different files.
 */
export const testGlb = (binBytes: number, fill = 0x5a): Buffer => {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8)
    head.writeUInt32LE(data.length, 0)
    head.write(type, 4)
    return Buffer.concat([head, data])
  }
  const json = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, buffers: [{ byteLength: binBytes }] }))
  const jsonChunk = chunk('JSON', Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]))
  const binChunk = chunk('BIN\0', Buffer.alloc(binBytes, fill))
  const header = Buffer.alloc(12)
  header.write('glTF', 0)
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(12 + jsonChunk.length + binChunk.length, 8)
  return Buffer.concat([header, jsonChunk, binChunk])
}
