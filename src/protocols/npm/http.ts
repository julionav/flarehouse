import { Predicate } from 'effect'
import { HttpError } from '../../contract.ts'

import { defaultUploadBytes } from '../../core/limits'
import { readBytes } from '../../core/http'
export const MAX_DIST_TAG_BODY_BYTES = 4 * 1024 // 4 KiB for dist-tag updates

export const RESERVED_NAMES = new Set(['__proto__', 'prototype', 'constructor'])

const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true })

const HEX_TABLE: string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))
const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE64_LUT = new Int16Array(128).fill(-1)
for (let i = 0; i < BASE64_CHARS.length; i++) {
  BASE64_LUT[BASE64_CHARS.charCodeAt(i)] = i
}

interface NativeBase64Ctor {
  fromBase64?: (
    input: string,
    options?: { readonly lastChunkHandling?: 'loose' | 'strict' | 'stop-before-partial' },
  ) => Uint8Array<ArrayBuffer>
}

interface NativeBase64Bytes {
  toBase64?: () => string
}

const nativeFromBase64 = (Uint8Array as unknown as NativeBase64Ctor).fromBase64

export function isReservedName(name: string): boolean {
  return RESERVED_NAMES.has(name)
}

export function encodeUtf8(text: string): Uint8Array<ArrayBuffer> {
  return TEXT_ENCODER.encode(text) as Uint8Array<ArrayBuffer>
}

export function encodeUtf8Into(
  text: string,
  destination: Uint8Array,
): { readonly read: number; readonly written: number } {
  return TEXT_ENCODER.encodeInto(text, destination)
}

export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return TEXT_DECODER.decode(bytes)
  } catch {
    throw new HttpError(400, 'Invalid UTF-8 encoding')
  }
}

export function toHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += HEX_TABLE[bytes[i]!]!
  }
  return out
}

export function toBase64(bytes: Uint8Array): string {
  const native = (bytes as unknown as NativeBase64Bytes).toBase64
  if (typeof native === 'function') {
    return native.call(bytes)
  }
  const len = bytes.length
  const parts: string[] = []
  let i = 0
  while (i + 2 < len) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!
    parts.push(
      BASE64_CHARS[(n >>> 18) & 63]!,
      BASE64_CHARS[(n >>> 12) & 63]!,
      BASE64_CHARS[(n >>> 6) & 63]!,
      BASE64_CHARS[n & 63]!,
    )
    i += 3
  }
  const rem = len - i
  if (rem === 1) {
    const n = bytes[i]! << 16
    parts.push(BASE64_CHARS[(n >>> 18) & 63]!, BASE64_CHARS[(n >>> 12) & 63]!, '=', '=')
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8)
    parts.push(
      BASE64_CHARS[(n >>> 18) & 63]!,
      BASE64_CHARS[(n >>> 12) & 63]!,
      BASE64_CHARS[(n >>> 6) & 63]!,
      '=',
    )
  }
  return parts.join('')
}

export function decodeBase64(input: string, maxBytes = defaultUploadBytes): Uint8Array<ArrayBuffer> {
  const maxEncoded = Math.ceil(maxBytes / 3) * 4
  if (nativeFromBase64 && input.length <= maxEncoded + 65_536) {
    let decoded: Uint8Array<ArrayBuffer>
    try {
      decoded = nativeFromBase64(input, { lastChunkHandling: 'strict' })
    } catch {
      throw new HttpError(400, 'Invalid base64 attachment data')
    }
    if (decoded.byteLength === 0) {
      throw new HttpError(400, 'Empty tarball attachment')
    }
    if (decoded.byteLength > maxBytes) {
      throw new HttpError(413, `Tarball exceeds maximum size of ${maxBytes} bytes`)
    }
    return decoded
  }

  // Fallback LUT decoder (Node 22 / runtimes without Uint8Array.fromBase64, or heavily whitespace-padded inputs)
  let cleanLen = 0
  let padding = 0
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i)
    if (code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09) continue
    if (code === 0x3d) {
      padding++
      cleanLen++
      continue
    }
    if (padding > 0 || code >= 128 || BASE64_LUT[code]! < 0) {
      throw new HttpError(400, 'Invalid base64 attachment data')
    }
    cleanLen++
  }

  if (cleanLen === 0 || cleanLen % 4 !== 0 || padding > 2) {
    throw new HttpError(400, 'Invalid base64 attachment data')
  }

  const outLen = (cleanLen / 4) * 3 - padding
  if (outLen <= 0) {
    throw new HttpError(400, 'Empty tarball attachment')
  }
  if (outLen > maxBytes) {
    throw new HttpError(413, `Tarball exceeds maximum size of ${maxBytes} bytes`)
  }

  const out = new Uint8Array(new ArrayBuffer(outLen))
  let outPos = 0
  let buf = 0
  let bits = 0

  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i)
    if (code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09 || code === 0x3d) {
      continue
    }
    buf = (buf << 6) | BASE64_LUT[code]!
    bits += 6
    if (bits >= 8) {
      bits -= 8
      if (outPos < outLen) {
        out[outPos++] = (buf >>> bits) & 0xff
      }
    }
  }

  if (outPos !== outLen || (bits && buf & ((1 << bits) - 1))) {
    throw new HttpError(400, 'Invalid base64 attachment data')
  }
  return out
}

export async function digestBytes(
  algorithm: 'SHA-1' | 'SHA-256' | 'SHA-512',
  data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const hash = await crypto.subtle.digest(algorithm, data)
  return new Uint8Array(hash)
}

// Fast synchronous 128-bit streaming fingerprint (4x32-bit FNV-1a/mix lanes) for ETag generation
// without async crypto or intermediate state-key string concatenation.
export class EtagHasher {
  private h1 = 0x811c9dc5
  private h2 = 0x9e3779b9
  private h3 = 0x85ebca6b
  private h4 = 0xc2b2ae35
  private pos = 0

  update(input: string): this {
    let { h1, h2, h3, h4, pos } = this
    for (let i = 0; i < input.length; i++) {
      const c = input.charCodeAt(i)
      h1 = Math.imul(h1 ^ c, 0x01000193)
      h2 = Math.imul(h2 ^ (c + pos), 0x85ebca6b)
      h3 = Math.imul(h3 ^ (c ^ (h1 >>> 13)), 0xc2b2ae35)
      h4 = Math.imul(h4 ^ (c ^ (h2 >>> 11)), 0x27d4eb2d)
      pos++
    }
    this.h1 = h1
    this.h2 = h2
    this.h3 = h3
    this.h4 = h4
    this.pos = pos
    return this
  }

  updateChar(c: number): this {
    const h1 = Math.imul(this.h1 ^ c, 0x01000193)
    const h2 = Math.imul(this.h2 ^ (c + this.pos), 0x85ebca6b)
    const h3 = Math.imul(this.h3 ^ (c ^ (h1 >>> 13)), 0xc2b2ae35)
    const h4 = Math.imul(this.h4 ^ (c ^ (h2 >>> 11)), 0x27d4eb2d)
    this.h1 = h1
    this.h2 = h2
    this.h3 = h3
    this.h4 = h4
    this.pos++
    return this
  }

  updateUint32(v: number): this {
    const h1 = Math.imul(this.h1 ^ v, 0x01000193)
    const h2 = Math.imul(this.h2 ^ (v + this.pos), 0x85ebca6b)
    const h3 = Math.imul(this.h3 ^ (v ^ (h1 >>> 13)), 0xc2b2ae35)
    const h4 = Math.imul(this.h4 ^ (v ^ (h2 >>> 11)), 0x27d4eb2d)
    this.h1 = h1
    this.h2 = h2
    this.h3 = h3
    this.h4 = h4
    this.pos++
    return this
  }

  digestHex(): string {
    let { h1, h2, h3, h4 } = this
    h1 ^= h3 >>> 16
    h2 ^= h4 >>> 16
    h3 ^= h1 >>> 13
    h4 ^= h2 >>> 13
    return (
      (h1 >>> 0).toString(16).padStart(8, '0') +
      (h2 >>> 0).toString(16).padStart(8, '0') +
      (h3 >>> 0).toString(16).padStart(8, '0') +
      (h4 >>> 0).toString(16).padStart(8, '0')
    )
  }
}

export function fastEtagHex(input: string): string {
  return new EtagHasher().update(input).digestHex()
}

export function parseSafeJson(text: string): unknown {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'Invalid JSON body')
  }
  assertNoReservedKeys(parsed, 0)
  return parsed
}

function assertNoReservedKeys(value: unknown, depth: number): void {
  if (depth > 64) {
    throw new HttpError(400, 'JSON nesting depth exceeded')
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoReservedKeys(value[i], depth + 1)
    }
    return
  }
  if (Predicate.isObject(value)) {
    const keys = Object.keys(value)
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!
      if (RESERVED_NAMES.has(key)) {
        throw new HttpError(400, `Forbidden property name: ${key}`)
      }
      assertNoReservedKeys(value[key], depth + 1)
    }
  }
}

export async function readBoundedJson(request: Request, limit: number): Promise<unknown> {
  const bytes = await readBytes(request, limit)
  if (bytes.byteLength === 0) {
    throw new HttpError(400, 'Empty JSON body')
  }
  return parseSafeJson(decodeUtf8(bytes))
}

export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: HeadersInit,
  contentType = 'application/json; charset=utf-8',
): Response {
  const headers = new Headers(extraHeaders)
  headers.set('content-type', contentType)
  if (!headers.has('cache-control')) {
    headers.set('cache-control', 'no-store')
  }
  return new Response(JSON.stringify(body), { status, headers })
}

export function jsonError(status: number, message: string, extraHeaders?: HeadersInit): Response {
  return jsonResponse({ error: message }, status, extraHeaders)
}

export function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false
  if (header === etag || header === '*') return true
  const trimmed = header.trim()
  if (trimmed === etag || trimmed === '*') return true
  const target = stripWeakPrefix(etag)
  if (!trimmed.includes(',')) {
    return stripWeakPrefix(trimmed) === target
  }
  for (const raw of trimmed.split(',')) {
    const candidate = raw.trim()
    if (!candidate) continue
    if (candidate === '*' || stripWeakPrefix(candidate) === target) {
      return true
    }
  }
  return false
}

function stripWeakPrefix(tag: string): string {
  return tag.startsWith('W/') || tag.startsWith('w/') ? tag.slice(2).trim() : tag
}
