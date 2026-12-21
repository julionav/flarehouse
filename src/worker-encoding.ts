// Optional HTTP content coding, after authorization, negotiation and revalidation.
// Skip search (permission-dependent), mutable API routes, tarballs and range reads.
const minSize = 64 * 1024
const maxSize = 4 * 1024 * 1024
const capacity = 2 * 1024 * 1024
type Cache = { entries: Map<string, ArrayBuffer>; size: number }
const scopes = new WeakMap<object, Cache>()

function acceptsGzip(request: Request) {
  const cf = (request as Request & { cf?: { clientAcceptEncoding?: string } }).cf
  const raw = cf?.clientAcceptEncoding ?? request.headers.get('accept-encoding')
  if (!raw) return false
  for (const part of raw.split(',')) {
    const match = /^\s*gzip\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(part)
    if (match) return match[1] === undefined || Number(match[1]) > 0
  }
  return false
}

function save(cache: Cache, key: string, data: ArrayBuffer) {
  if (data.byteLength > capacity || cache.entries.has(key)) return
  while (cache.entries.size && (cache.entries.size >= 48 || cache.size + data.byteLength > capacity)) {
    const first = cache.entries.keys().next().value!
    cache.size -= cache.entries.get(first)!.byteLength
    cache.entries.delete(first)
  }
  cache.entries.set(key, data)
  cache.size += data.byteLength
}

export async function encodeNpmMetadata(
  request: Request,
  url: URL,
  response: Response,
  scope: object,
  epoch: string,
) {
  if (
    !['GET', 'HEAD'].includes(request.method) ||
    ![200, 304].includes(response.status) ||
    !url.pathname.startsWith('/npm/') ||
    url.pathname.includes('/-/') ||
    url.search ||
    url.pathname.length > 2048 ||
    response.headers.has('content-encoding') ||
    request.headers.has('range')
  )
    return response
  const type = response.headers.get('content-type')?.split(';', 1)[0]
  const etag = response.headers.get('etag')
  if (!etag || (type !== 'application/json' && type !== 'application/vnd.npm.install-v1+json'))
    return response
  const size = Number(response.headers.get('content-length'))
  const revalidation = response.status === 304
  if (!revalidation && (!Number.isSafeInteger(size) || size < minSize || size > maxSize)) return response
  response.headers.append('vary', 'Accept-Encoding')
  if (!acceptsGzip(request)) return response
  const key = JSON.stringify([epoch, url.origin, url.pathname, type, etag])
  let cache = scopes.get(scope)
  if (!cache) {
    cache = { entries: new Map(), size: 0 }
    scopes.set(scope, cache)
  }
  let gzip = cache.entries.get(key)
  if (!gzip && revalidation) return response
  if (gzip) {
    cache.entries.delete(key)
    cache.entries.set(key, gzip)
    void response.body?.cancel().catch(() => {})
  } else if (request.method === 'GET' && response.body) {
    const bytes = await response.arrayBuffer()
    try {
      gzip = await new Response(
        new Response(bytes).body!.pipeThrough(new CompressionStream('gzip')),
      ).arrayBuffer()
      save(cache, key, gzip)
    } catch {
      return new Response(bytes, { headers: response.headers })
    }
  }
  const headers = new Headers(response.headers)
  if (!etag.startsWith('W/')) headers.set('etag', 'W/' + etag)
  headers.set('content-encoding', 'gzip')
  if (gzip && !revalidation) headers.set('content-length', String(gzip.byteLength))
  else headers.delete('content-length')
  // Workers must not compress gzip bytes a second time.
  return new Response(request.method === 'HEAD' || revalidation ? null : gzip, {
    status: response.status,
    headers,
    encodeBody: 'manual',
  } as ResponseInit)
}
