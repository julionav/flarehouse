import { HttpError } from '../contract'

// Non-streaming readers are only for small metadata and inline files.
const maxBody = 16 * 1024 * 1024

export function checkLength(request: Pick<Request, 'headers'>, limit = maxBody) {
  const length = request.headers.get('content-length')
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
    throw new HttpError(413, 'Request too large')
  }
}

export async function readBytes(request: Request, limit = maxBody): Promise<Uint8Array<ArrayBuffer>> {
  limit = Math.min(limit, maxBody)
  checkLength(request, limit)
  const declared = request.headers.get('content-length')
  if (!request.body) {
    if (Number(declared) > 0) throw new HttpError(400, 'Content-Length does not match body')
    return new Uint8Array()
  }
  const reader = request.body.getReader()
  let bytes = new Uint8Array(Math.min(limit, Number(request.headers.get('content-length')) || 16384))
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > limit) {
        void reader.cancel().catch(() => {})
        throw new HttpError(413, 'Request too large')
      }
      if (bytes.length < size) {
        const next = new Uint8Array(Math.min(limit, Math.max(size, 2 * bytes.length)))
        next.set(bytes)
        bytes = next
      }
      bytes.set(part.value, size - part.value.length)
    }
  } finally {
    reader.releaseLock()
  }
  if (declared !== null && size !== Number(declared))
    throw new HttpError(400, 'Content-Length does not match body')
  return bytes.subarray(0, size)
}

export async function readJson(request: Request, limit = maxBody): Promise<unknown> {
  const bytes = await readBytes(request, limit)
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new HttpError(400, 'Invalid JSON')
  }
}

export async function hex(algorithm: 'SHA-256' | 'SHA-512' | 'SHA-1', data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(algorithm, data as Uint8Array<ArrayBuffer>)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

export function segment(value: string, label: string) {
  if (
    typeof value !== 'string' ||
    !/^[a-zA-Z0-9@_+~!.:=-]{1,255}$/.test(value) ||
    value === '.' ||
    value === '..' ||
    Object.hasOwn(Object.prototype, value) ||
    value === 'prototype'
  )
    throw new HttpError(400, 'Invalid ' + label)
  return value
}

export function packageName(value: string) {
  if (typeof value !== 'string' || value.length > 512) throw new HttpError(400, 'Invalid package')
  for (const part of value.split('/')) segment(part, 'package')
  return value
}

export function matches(request: Request, etag: string) {
  const values = request.headers.get('if-none-match')?.split(',')
  return values?.some((x) => x.trim() === '*' || x.trim().replace(/^W\//, '') === etag) ?? false
}

export function errorResponse(error: unknown) {
  if (error instanceof HttpError) {
    return Response.json({ error: error.message }, { status: error.status, headers: error.headers })
  }
  if (error instanceof URIError || error instanceof SyntaxError)
    return Response.json({ error: 'Invalid request' }, { status: 400 })
  return Response.json({ error: 'Registry unavailable' }, { status: 503, headers: { 'retry-after': '2' } })
}
