import { randomBytes } from 'node:crypto'

// Crockford's base32, as the ULID spec uses it.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/**
 * A ULID: 10 characters of millisecond time, then 16 random ones. Used as the
 * revision id in Scan file keys (`scans/<scanId>/<rendition>-<revId>.<ext>`,
 * scan-storage-spec §3.2), so every write gets a fresh key that sorts by time.
 */
export const ulid = (now: number = Date.now()): string => {
  let time = ''
  for (let i = 0, t = now; i < 10; i++, t = Math.floor(t / 32)) {
    time = ALPHABET[t % 32] + time
  }
  // 256 is a multiple of 32, so `byte % 32` stays uniform.
  const random = Array.from(randomBytes(16), (byte) => ALPHABET[byte % 32]).join('')
  return time + random
}
