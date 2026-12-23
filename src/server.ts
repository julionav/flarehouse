import { Effect, ManagedRuntime } from 'effect'
import { formats, HttpError, type Adapter, type Format, type Registry } from './contract'
import { Storage, type Store } from './storage/store'
import { Access, credentials, type Identity } from './core/access'
import { checkLength, errorResponse } from './core/http'
import { defaultUploadBytes } from './core/limits'
import { consoleApi } from './core/api'
import { mount, registry } from './core/registry'
import type { BlobCache } from './core/download'

export interface Routes {
  adapters: Partial<Record<Format, Adapter>>
  mcp?: (request: Request, registryFor: (format: Format) => Registry) => Promise<Response>
}
export interface Options extends Routes {
  uploadLimit?: number
  unpackedLimit?: number
  ownerKey: string
  origin: string
  cache?: BlobCache
  asset?: (path: string) => Promise<Response>
}

const htmlPolicy =
  "default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'"
const artifactPolicy = "default-src 'none'; sandbox; frame-ancestors 'none'; base-uri 'none'"

function safe(request: Request, response: Response, asset: boolean, https: boolean) {
  const isHtmlAsset = asset && response.status < 400
  const headers = new Headers(response.headers)
  headers.set('x-content-type-options', 'nosniff')
  headers.set('x-frame-options', 'DENY')
  headers.set('referrer-policy', 'no-referrer')
  headers.set('cross-origin-resource-policy', 'same-origin')
  headers.set('permissions-policy', 'camera=(), microphone=(), geolocation=()')
  headers.set('content-security-policy', isHtmlAsset ? htmlPolicy : artifactPolicy)
  if (isHtmlAsset) headers.set('cross-origin-opener-policy', 'same-origin')
  if (https) headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains')
  if (!isHtmlAsset && headers.get('cache-control') !== 'no-store')
    headers.set('cache-control', 'private, no-store')
  return new Response(request.method === 'HEAD' ? null : response.body, { status: response.status, headers })
}

function assetPath(path: string) {
  if (path === '/') return '/site/index.html'
  if (path === '/app' || path.startsWith('/app/')) return '/web/index.html'
  if (
    path === '/self-host.txt' ||
    path === '/favicon.svg' ||
    /^\/assets\/[a-zA-Z0-9_@-][a-zA-Z0-9_@.-]*$/.test(path)
  )
    return path
  return undefined
}

async function dispatch(store: Store, request: Request, options: Options) {
  const url = new URL(request.url)
  const path = url.pathname
  if (
    url.origin !== options.origin ||
    (request.headers.has('origin') && request.headers.get('origin') !== options.origin)
  ) {
    throw new HttpError(403, 'Origin not allowed')
  }
  if (request.method === 'GET' || request.method === 'HEAD') {
    if (path === '/healthz') return Response.json({ ok: true })
    const asset = assetPath(path)
    if (asset && options.asset) return options.asset(asset)
  }
  const uploadLimit = options.uploadLimit ?? defaultUploadBytes
  checkLength(request, path.startsWith('/api/') || path === '/mcp' ? undefined : uploadLimit)
  const access = new Access(store, options.ownerKey)
  const make = (format: Format, identity: Identity) =>
    registry({
      request,
      format,
      identity,
      store,
      cache: options.cache,
      origin: options.origin,
      uploadLimit,
      unpackedLimit: options.unpackedLimit,
    })
  if (path.startsWith('/api/')) return consoleApi(request, access, store, make)
  if (path === '/mcp' && options.mcp) {
    const actor = await access.identify(credentials(request), false)
    const identity: Identity = {
      id: actor.id,
      owner: false,
      grants: actor.grants
        .filter((g) => g.actions.includes('read'))
        .map((g) => ({ ...g, actions: ['read'] })),
    }
    // All batch items and formats share one sticky budget. Ignore HTTP range and validator
    // headers on the RPC envelope so integrity checks always read the complete file.
    let metadataBytes = 8 * 1024 * 1024
    let downloadBytes = 16 * 1024 * 1024
    let downloads = 64
    let reads = 256
    let exhausted: string | null = null
    const failBudget = (message: string): never => {
      exhausted = message
      throw new HttpError(413, message)
    }
    const budget = {
      check() {
        if (exhausted) throw new HttpError(413, exhausted)
      },
      metadata(size: number) {
        if (exhausted) throw new HttpError(413, exhausted)
        if (--reads < 0 || (metadataBytes -= size) < 0) failBudget('Metadata budget exceeded')
      },
      download(size: number) {
        if (exhausted) throw new HttpError(413, exhausted)
        if ((downloadBytes -= size) < 0 || --downloads < 0) failBudget('Download budget exceeded')
      },
    }
    const readRequest = new Request(request.url)
    return options.mcp(request, (format) =>
      registry({
        request: readRequest,
        format,
        identity,
        store,
        cache: options.cache,
        origin: options.origin,
        budget,
      }),
    )
  }
  const format = formats.find((fmt) => path === mount(fmt) || path.startsWith(mount(fmt) + '/'))
  const adapter = format && options.adapters[format]
  if (!format || !adapter) throw new HttpError(404, 'Route not found')
  let identity: Identity
  try {
    identity = await access.identify(credentials(request, format))
  } catch (err) {
    if (!(err instanceof HttpError) || err.status !== 401) throw err
    if (format === 'oci')
      return Response.json(
        { errors: [{ code: 'UNAUTHORIZED', message: 'Authentication required' }] },
        {
          status: 401,
          headers: {
            'www-authenticate': 'Basic realm="Flarehouse"',
            'Docker-Distribution-API-Version': 'registry/2.0',
          },
        },
      )
    if (['go', 'maven', 'nuget', 'pypi'].includes(format))
      throw new HttpError(401, 'Credentials required', { 'www-authenticate': 'Basic realm="Flarehouse"' })
    throw err
  }
  const session = make(format, identity)
  try {
    return await adapter(request, session)
  } finally {
    await session.disposeUploads()
  }
}

const serve = Effect.fn('Flarehouse.serve')(function* (request: Request, options: Options) {
  const store = yield* Storage
  const response = yield* Effect.tryPromise({
    try: () => dispatch(store, request, options),
    catch: errorResponse,
  }).pipe(Effect.match({ onSuccess: (value) => value, onFailure: (failure) => failure }))
  return safe(
    request,
    response,
    Boolean(assetPath(new URL(request.url).pathname)),
    options.origin.startsWith('https://'),
  )
})

export function createServer(store: Store) {
  const runtime = ManagedRuntime.make(Storage.layer(store))
  return {
    fetch: (request: Request, options: Options) => runtime.runPromise(serve(request, options)),
    dispose: () => runtime.dispose(),
  }
}
