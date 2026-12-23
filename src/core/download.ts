import { HttpError, type FileInfo, type Format } from '../contract'
import type { Store } from '../storage/store'
import { matches, packageName, segment } from './http'
import { blobKey } from './files'
import { openBlocks } from './blocks'

export interface BlobCache {
  get(key: string, range?: string): Promise<Response | undefined>
  put(key: string, value: Response): void
}

export { blobKey } from './files'

function byteRange(range: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(range)
  if (match && (match[1] || match[2]) && size > 0) {
    const start = match[1] ? Number(match[1]) : Math.max(size - Number(match[2]), 0)
    const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
    if (start <= end && start < size) return { start, end }
  }
  throw new HttpError(416, 'Invalid range', { 'content-range': 'bytes */' + size })
}

function fileHeaders(file: FileInfo) {
  return new Headers({
    'content-type': file.contentType,
    'content-length': String(file.size),
    'content-disposition': 'attachment; filename="' + file.name + '"',
    'accept-ranges': 'bytes',
    etag: '"' + file.sha256 + '"',
    'x-checksum-sha256': file.sha256,
    'cache-control': 'private, no-store',
  })
}

// Accept a cache-produced partial response only when the byte interval matches exactly.
// If a cache ignores Range, slice its full 200 below. A malformed 206 falls back to the store.
function validPartial(response: Response, range?: string) {
  if (!range || !response.body) return false
  const parts = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '')
  if (!parts) return false
  const size = Number(parts[3])
  if (!Number.isSafeInteger(size)) return false
  try {
    const { start, end } = byteRange(range, size)
    return (
      Number(parts[1]) === start &&
      Number(parts[2]) === end &&
      Number(response.headers.get('content-length')) === end - start + 1
    )
  } catch {
    return false
  }
}

// Cache hits can be streamed straight to the client. Stop as soon as a requested range ends.
function sliceStream(body: ReadableStream<Uint8Array>, start: number, end: number) {
  const reader = body.getReader()
  let offset = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (offset <= end) {
        const chunk = await reader.read()
        if (chunk.done) throw new Error('Incomplete cached artifact')
        const before = offset
        offset += chunk.value.byteLength
        if (offset <= start) continue
        controller.enqueue(chunk.value.subarray(Math.max(0, start - before), end - before + 1))
        if (offset > end) {
          controller.close()
          void reader.cancel().catch(() => {})
        }
        return
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
}

export async function download(
  request: Request,
  store: Store,
  cache: BlobCache | undefined,
  format: Format,
  name: string,
  version: string,
  filename: string,
  resolve: () => Promise<FileInfo | undefined>,
) {
  // This function is only reachable after package authorization. A published filename is never replaced.
  const key = [format, packageName(name), segment(version, 'version'), segment(filename, 'filename')]
    .map(encodeURIComponent)
    .join('/')
  const range = request.headers.get('range')
  const validator = request.headers.get('if-range')
  const cacheRange =
    range && !validator && request.method === 'GET' && /^bytes=(?:\d{1,12}-\d{0,12}|-\d{1,12})$/.test(range)
      ? range
      : undefined
  let hit = await cache?.get(key, cacheRange)
  if (hit && hit.status !== 200 && !(hit.status === 206 && validPartial(hit, cacheRange))) {
    void hit.body?.cancel().catch(() => {})
    hit = undefined
  }
  const file = hit ? undefined : await resolve()
  if (!hit && !file) throw new HttpError(404, 'Artifact not found')
  const headers = hit ? new Headers(hit.headers) : fileHeaders(file!)
  headers.set('cache-control', 'private, no-store')
  headers.set('x-flarehouse-cache', hit ? 'HIT' : cache ? 'MISS' : 'BYPASS')
  const cacheBlocks = !!file?.blocks && file.size > 16 * 1024 * 1024
  if (cacheBlocks && cache) headers.set('x-flarehouse-cache', 'BLOCKS')
  const etag = headers.get('etag')!
  const unchanged = matches(request, etag)
  if (unchanged || request.method === 'HEAD') {
    void hit?.body?.cancel().catch(() => {})
    if (unchanged)
      return new Response(null, {
        status: 304,
        headers: { etag, 'x-flarehouse-cache': headers.get('x-flarehouse-cache')! },
      })
    return new Response(null, { headers })
  }
  if (hit?.status === 206) return new Response(hit.body, { status: 206, headers })
  const size = Number(headers.get('content-length'))
  let part
  try {
    part = range && (!validator || validator === etag) ? byteRange(range, size) : undefined
  } catch (error) {
    void hit?.body?.cancel().catch(() => {})
    throw error
  }
  const slice = part ? { offset: part.start, length: part.end - part.start + 1 } : undefined
  const data =
    hit ??
    (file!.blocks
      ? await openBlocks(store, file!, slice, cacheBlocks ? cache : undefined)
      : (await store.get(blobKey(file!.sha256), slice))?.body)
  if (!data) throw new HttpError(503, 'Missing artifact data')
  if (part) {
    if (!data.body) throw new HttpError(503, 'Missing artifact data')
    const bytes = hit ? sliceStream(data.body, part.start, part.end) : data.body
    headers.set('content-range', `bytes ${part.start}-${part.end}/${size}`)
    headers.set('content-length', String(part.end - part.start + 1))
    return new Response(bytes, { status: 206, headers })
  }
  const response = new Response(data.body, { headers })
  // Cloning an arbitrarily large stream can buffer the full file on a slow branch.
  if (!hit && cache && !cacheBlocks && file && file.size <= 16 * 1024 * 1024) cache.put(key, response.clone())
  return response
}
