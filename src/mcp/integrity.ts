const HEX_64_RE = /^[0-9a-f]{64}$/i
const SHA256_PREFIX_RE = /^sha256:([0-9a-f]{64})$/i
const SRI_SHA256_RE = /^sha256-([A-Za-z0-9+/]{43}=|[A-Za-z0-9+/]{44})$/

const HEX_LUT: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))

export const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true })
export const UTF8_LOSSY_DECODER = new TextDecoder('utf-8', { fatal: false })

const BINARY_EXTENSIONS = new Set([
  '.tgz',
  '.tar',
  '.gz',
  '.bz2',
  '.xz',
  '.zst',
  '.zip',
  '.whl',
  '.crate',
  '.jar',
  '.war',
  '.ear',
  '.nupkg',
  '.snupkg',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.pdf',
  '.wasm',
  '.bin',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.class',
  '.pyc',
  '.o',
  '.a',
  '.mp4',
  '.mp3',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
])

const TEXT_EXTENSIONS = new Set([
  '.json',
  '.xml',
  '.pom',
  '.nuspec',
  '.toml',
  '.yaml',
  '.yml',
  '.mod',
  '.sum',
  '.info',
  '.txt',
  '.md',
  '.rst',
  '.ini',
  '.cfg',
  '.conf',
  '.sha256',
  '.sha512',
  '.sha1',
  '.md5',
  '.asc',
  '.sig',
  '.properties',
  '.csv',
  '.ts',
  '.js',
  '.mjs',
  '.cjs',
  '.css',
  '.html',
  '.svg',
  '.lock',
])

const TEXT_BASENAMES = new Set(['manifest', 'license', 'readme', 'notice', 'changelog', 'go.mod', 'go.sum'])

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) {
    throw new Error('Invalid hex string')
  }
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return bytes
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += HEX_LUT[bytes[i]!]!
  }
  return out
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize)
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

export function hexToBase64(hex: string): string {
  return bytesToBase64(hexToBytes(hex))
}

export function sha256ToSri(sha256Hex: string): string {
  return `sha256-${hexToBase64(sha256Hex)}`
}

export function sha512ToSri(sha512Hex: string): string {
  return `sha512-${hexToBase64(sha512Hex)}`
}

export function normalizeExpectedSha256(input: string): string | null {
  const trimmed = input.trim()
  if (HEX_64_RE.test(trimmed)) {
    return trimmed.toLowerCase()
  }
  const prefixed = SHA256_PREFIX_RE.exec(trimmed)
  if (prefixed?.[1]) {
    return prefixed[1].toLowerCase()
  }
  const sri = SRI_SHA256_RE.exec(trimmed)
  if (sri?.[1]) {
    try {
      const binary = atob(sri[1])
      if (binary.length !== 32) return null
      const bytes = new Uint8Array(32)
      for (let i = 0; i < 32; i += 1) {
        bytes[i] = binary.charCodeAt(i)
      }
      return bytesToHex(bytes)
    } catch {
      return null
    }
  }
  return null
}

export function constantTimeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length)
  let diff = a.length ^ b.length
  for (let i = 0; i < len; i += 1) {
    const ca = i < a.length ? a.charCodeAt(i) : 0
    const cb = i < b.length ? b.charCodeAt(i) : 0
    diff |= ca ^ cb
  }
  return diff === 0
}

export async function digestHex(
  algorithm: 'SHA-256' | 'SHA-512' | 'SHA-1',
  data: Uint8Array,
): Promise<string> {
  // Avoid copying multi-MiB buffers when the Uint8Array already owns its full ArrayBuffer.
  const input: BufferSource =
    data.buffer instanceof ArrayBuffer && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
      ? (data as Uint8Array<ArrayBuffer>)
      : (data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer)
  const digest = await crypto.subtle.digest(algorithm, input)
  return bytesToHex(new Uint8Array(digest))
}

export async function readBoundedStream(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<{ data: Uint8Array; truncated: boolean }> {
  if (!body) {
    return { data: new Uint8Array(0), truncated: false }
  }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let collected = 0
  let truncated = false

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue

      const remaining = maxBytes - collected
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining))
          collected += remaining
        }
        truncated = true
        await reader.cancel()
        break
      }
      chunks.push(value)
      collected += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }

  if (chunks.length === 0) {
    return { data: new Uint8Array(0), truncated }
  }
  if (chunks.length === 1) {
    return { data: chunks[0]!, truncated }
  }

  const out = new Uint8Array(collected)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { data: out, truncated }
}

function fileExtension(filename: string): string {
  const lower = filename.toLowerCase()
  const dot = lower.lastIndexOf('.')
  return dot >= 0 ? lower.slice(dot) : ''
}

function isTextMediaType(contentType: string): boolean {
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (mediaType.startsWith('text/')) return true
  if (mediaType === 'application/json' || mediaType.endsWith('+json')) return true
  if (mediaType === 'application/xml' || mediaType.endsWith('+xml')) return true
  if (
    mediaType === 'application/yaml' ||
    mediaType === 'application/x-yaml' ||
    mediaType === 'application/toml' ||
    mediaType === 'application/javascript' ||
    mediaType === 'application/ecmascript'
  ) {
    return true
  }
  return false
}

export function isTextLikeFile(filename: string, contentType: string, sample: Uint8Array): boolean {
  const lower = filename.toLowerCase()
  const ext = fileExtension(lower)
  if (BINARY_EXTENSIONS.has(ext)) return false

  if (lower === 'blob' && !isTextMediaType(contentType)) {
    return false
  }

  const inspectLen = Math.min(sample.byteLength, 4096)
  let suspicious = 0
  for (let i = 0; i < inspectLen; i += 1) {
    const byte = sample[i]!
    if (byte === 0) return false
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) {
      suspicious += 1
    }
  }
  if (inspectLen > 0 && suspicious / inspectLen > 0.1) {
    return false
  }

  if (isTextMediaType(contentType) || TEXT_EXTENSIONS.has(ext) || TEXT_BASENAMES.has(lower)) {
    return true
  }

  try {
    UTF8_FATAL_DECODER.decode(sample.subarray(0, inspectLen))
    return true
  } catch {
    return false
  }
}
