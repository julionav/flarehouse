import { createHash } from 'node:crypto'

// Legacy .md5 sidecars for Maven clients only. Storage and cache identities use SHA-256.
export function md5Hex(bytes: Uint8Array) {
  return createHash('md5').update(bytes).digest('hex')
}
