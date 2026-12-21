import { HttpError, type Adapter, type Registry } from '../../contract'
import { hex, matches } from '../../core/http'
import { bodyChunks } from '../../core/files'
import { validateCrateArchive } from './archive'
import {
  cargoErrorResponse,
  crateFilename,
  decodeSegment,
  latestRelease,
  matchSparsePath,
  normalizeSearchTerm,
  parsePublishMetadata,
  MAX_PUBLISH_JSON_BYTES,
  releaseDescription,
  renderIndex,
  validateCrateName,
  validateCrateVersion,
} from './model'

const utf8 = new TextEncoder()

function splitPath(path: string): string[] {
  const trimmed = path.startsWith('/') ? path.slice(1) : path
  if (trimmed.length === 0) return []
  return trimmed.split('/')
}

async function handleConfig(request: Request, registry: Registry): Promise<Response> {
  const body = JSON.stringify({
    dl: `${registry.base}/api/v1/crates/{crate}/{version}/download`,
    api: registry.base,
    'auth-required': true,
  })
  const etag = `"${await hex('SHA-256', utf8.encode(body))}"`
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    etag,
    'cache-control': 'private, no-cache',
  }
  if (matches(request, etag)) {
    return new Response(null, { status: 304, headers })
  }
  return new Response(body, { status: 200, headers })
}

async function handleSparseIndex(
  request: Request,
  registry: Registry,
  canonicalName: string,
): Promise<Response> {
  const pkg = await registry.get(canonicalName)
  if (!pkg || pkg.releases.length === 0) {
    throw new HttpError(404, 'Crate not found')
  }
  const body = renderIndex(pkg)
  const etag = `"${await hex('SHA-256', utf8.encode(body))}"`
  const headers = {
    'content-type': 'text/plain; charset=utf-8',
    etag,
    'cache-control': 'private, no-cache',
  }
  if (matches(request, etag)) {
    return new Response(null, { status: 304, headers })
  }
  return new Response(body, { status: 200, headers })
}

async function readPublish(request: Request, registry: Registry) {
  const source = bodyChunks(request, registry.uploadLimit)
  let pending: Uint8Array = new Uint8Array()
  async function take(size: number) {
    const bytes = new Uint8Array(size)
    let used = 0
    while (used < size) {
      if (!pending.length) {
        const next = await source.next()
        if (next.done) throw new HttpError(400, 'Truncated crate envelope')
        pending = next.value
      }
      const n = Math.min(pending.length, size - used)
      bytes.set(pending.subarray(0, n), used)
      pending = pending.subarray(n)
      used += n
    }
    return bytes
  }
  async function* archive() {
    if (pending.length) yield pending
    pending = new Uint8Array()
    yield* source
  }
  try {
    const length = new DataView((await take(4)).buffer).getUint32(0, true)
    if (!length || length > MAX_PUBLISH_JSON_BYTES)
      throw new HttpError(400, 'Invalid publish metadata length')
    const parsed = parsePublishMetadata(await take(length))
    registry.require('publish', parsed.canonicalName)
    const size = new DataView((await take(4)).buffer).getUint32(0, true)
    if (size > registry.uploadLimit) throw new HttpError(413, 'Crate exceeds upload budget')
    const crate = await registry.ingest(archive(), size)
    if (!size || crate.byteLength !== size) throw new HttpError(400, 'Invalid crate payload length')
    return { parsed, crate }
  } finally {
    await source.return(undefined)
  }
}
async function handlePublish(request: Request, registry: Registry): Promise<Response> {
  const { parsed, crate } = await readPublish(request, registry)
  await validateCrateArchive(crate, parsed.canonicalName, parsed.version, registry.unpackedLimit)
  await registry.publish({
    name: parsed.canonicalName,
    version: parsed.version,
    metadata: parsed.metadata,
    files: [
      {
        name: parsed.filename,
        data: crate,
        contentType: 'application/gzip',
      },
    ],
  })
  return Response.json({
    warnings: {
      invalid_categories: [],
      invalid_badges: [],
      other: [],
    },
  })
}

async function handleDownload(registry: Registry, rawName: string, rawVersion: string): Promise<Response> {
  const { canonical } = validateCrateName(decodeSegment(rawName, 'crate'))
  const version = validateCrateVersion(decodeSegment(rawVersion, 'version'))
  return registry.download(canonical, version, crateFilename(canonical, version))
}

async function handleYank(
  registry: Registry,
  rawName: string,
  rawVersion: string,
  yanked: boolean,
): Promise<Response> {
  const { canonical } = validateCrateName(decodeSegment(rawName, 'crate'))
  const version = validateCrateVersion(decodeSegment(rawVersion, 'version'))
  await registry.yank(canonical, version, yanked)
  return Response.json({ ok: true })
}

async function handleSearch(request: Request, registry: Registry): Promise<Response> {
  const url = new URL(request.url)
  const query = normalizeSearchTerm(url.searchParams.get('q') ?? '')
  const rawPerPage = url.searchParams.get('per_page')
  let perPage = 10
  if (rawPerPage !== null) {
    if (!/^\d+$/.test(rawPerPage)) throw new HttpError(400, 'Invalid per_page')
    perPage = Math.max(1, Math.min(100, Number(rawPerPage)))
  }

  const packages = await registry.list()
  const matched = packages
    .map((pkg) => {
      const latest = latestRelease(pkg)
      if (!latest) return null
      const description = releaseDescription(latest)
      const haystack = normalizeSearchTerm(`${pkg.name} ${description ?? ''}`)
      if (query.length > 0 && !haystack.includes(query)) return null
      return {
        name: pkg.name,
        max_version: latest.version,
        description,
      }
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((a, b) => a.name.localeCompare(b.name))

  return Response.json(
    {
      crates: matched.slice(0, perPage),
      meta: { total: matched.length },
    },
    { headers: { 'cache-control': 'private, no-cache' } },
  )
}

async function dispatchApi(request: Request, registry: Registry, segments: string[]): Promise<Response> {
  const method = request.method
  const isRead = method === 'GET' || method === 'HEAD'

  if (segments.length === 3 && segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'crates') {
    if (!isRead) throw new HttpError(405, 'Method not allowed', { allow: 'GET, HEAD' })
    return handleSearch(request, registry)
  }

  if (
    segments.length === 4 &&
    segments[0] === 'api' &&
    segments[1] === 'v1' &&
    segments[2] === 'crates' &&
    segments[3] === 'new'
  ) {
    if (method !== 'PUT') throw new HttpError(405, 'Method not allowed', { allow: 'PUT' })
    return handlePublish(request, registry)
  }

  if (segments.length === 6 && segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'crates') {
    const [, , , rawName, rawVersion, action] = segments
    if (action === 'download') {
      if (!isRead) throw new HttpError(405, 'Method not allowed', { allow: 'GET, HEAD' })
      return handleDownload(registry, rawName, rawVersion)
    }
    if (action === 'yank') {
      if (method !== 'DELETE') throw new HttpError(405, 'Method not allowed', { allow: 'DELETE' })
      return handleYank(registry, rawName, rawVersion, true)
    }
    if (action === 'unyank') {
      if (method !== 'PUT') throw new HttpError(405, 'Method not allowed', { allow: 'PUT' })
      return handleYank(registry, rawName, rawVersion, false)
    }
  }

  throw new HttpError(404, 'Not found')
}

export const handle: Adapter = async (request, registry) => {
  const segments = splitPath(registry.path)
  const method = request.method
  const isRead = method === 'GET' || method === 'HEAD'

  if (segments[0] === 'api') {
    try {
      return await dispatchApi(request, registry, segments)
    } catch (error) {
      if (error instanceof HttpError) {
        return cargoErrorResponse(error)
      }
      throw error
    }
  }

  const indexSegments = segments[0] === 'index' ? segments.slice(1) : segments
  if (indexSegments.length === 1 && indexSegments[0] === 'config.json') {
    if (!isRead) throw new HttpError(405, 'Method not allowed', { allow: 'GET, HEAD' })
    return handleConfig(request, registry)
  }

  if (indexSegments.length >= 2 && indexSegments.length <= 3 && indexSegments.every((s) => s.length > 0)) {
    const decodedIndexSegments = indexSegments.map((s) => decodeSegment(s, 'index path'))
    const crateName = matchSparsePath(decodedIndexSegments)
    if (crateName !== null) {
      if (!isRead) throw new HttpError(405, 'Method not allowed', { allow: 'GET, HEAD' })
      return handleSparseIndex(request, registry, crateName)
    }
  }

  throw new HttpError(404, 'Not found')
}
