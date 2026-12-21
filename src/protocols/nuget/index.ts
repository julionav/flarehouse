import { HttpError, type Adapter, type Registry } from '../../contract'
import { readMultipart } from '../../core/multipart'
import { hex, matches } from '../../core/http'
import { inspectNupkg, isPrerelease, parseNuGetVersion, validateNuGetId } from './nuspec'
import { buildCatalogEntry, buildSearchEntry, cachedServiceIndex, metaOf, sortedReleases } from './views'

const utf8 = new TextEncoder()

function splitPath(path: string): string[] {
  const trimmed = path.startsWith('/') ? path.slice(1) : path
  if (trimmed.length === 0) return []
  return trimmed.split('/')
}

function decodeSegment(raw: string, label: string): string {
  if (raw.length === 0) throw new HttpError(400, `Invalid ${label}`)
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    throw new HttpError(400, `Invalid ${label}`)
  }
  if (
    decoded.includes('/') ||
    decoded.includes('\\') ||
    decoded.includes('\0') ||
    decoded === '.' ||
    decoded === '..'
  ) {
    throw new HttpError(400, `Invalid ${label}`)
  }
  return decoded
}

async function jsonWithEtag(request: Request, payload: unknown): Promise<Response> {
  const body = JSON.stringify(payload)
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

async function handleServiceIndex(request: Request, registry: Registry): Promise<Response> {
  const { bytes, etag } = await cachedServiceIndex(registry.base)
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(bytes.byteLength),
    etag,
    'cache-control': 'private, no-cache',
  }
  if (matches(request, etag)) {
    return new Response(null, { status: 304, headers })
  }
  return new Response(bytes, { status: 200, headers })
}

async function handleFlatContainerVersions(
  request: Request,
  registry: Registry,
  rawId: string,
): Promise<Response> {
  const { idLower } = validateNuGetId(decodeSegment(rawId, 'package'))
  const pkg = await registry.get(idLower)
  if (!pkg || pkg.releases.length === 0) {
    throw new HttpError(404, 'Package not found')
  }
  return jsonWithEtag(request, { versions: sortedReleases(pkg).map((r) => r.version) })
}

async function handleFlatContainerFile(
  registry: Registry,
  rawId: string,
  rawVersion: string,
  rawFilename: string,
): Promise<Response> {
  const { idLower } = validateNuGetId(decodeSegment(rawId, 'package'))
  const { normalizedLower: versionLower } = parseNuGetVersion(decodeSegment(rawVersion, 'version'))
  const filename = decodeSegment(rawFilename, 'filename').toLowerCase()
  const expectedNupkg = `${idLower}.${versionLower}.nupkg`
  const expectedNuspec = `${idLower}.nuspec`
  if (filename !== expectedNupkg && filename !== expectedNuspec) {
    throw new HttpError(404, 'Package file not found')
  }
  return registry.download(idLower, versionLower, filename)
}

async function handleRegistrationIndex(
  request: Request,
  registry: Registry,
  rawId: string,
): Promise<Response> {
  const { idLower } = validateNuGetId(decodeSegment(rawId, 'package'))
  const pkg = await registry.get(idLower)
  if (!pkg || pkg.releases.length === 0) {
    throw new HttpError(404, 'Package not found')
  }
  const ordered = sortedReleases(pkg)
  const lower = ordered[0].version
  const upper = ordered[ordered.length - 1].version
  const pageUrl = `${registry.base}/v3/registration/${idLower}/index.json#page/${lower}/${upper}`
  const items = ordered.map((release) => ({
    '@id': `${registry.base}/v3/registration/${idLower}/${release.version}.json`,
    packageContent: `${registry.base}/v3-flatcontainer/${idLower}/${release.version}/${idLower}.${release.version}.nupkg`,
    catalogEntry: buildCatalogEntry(registry, pkg, release),
  }))

  return jsonWithEtag(request, {
    '@id': `${registry.base}/v3/registration/${idLower}/index.json`,
    '@type': ['catalog:CatalogRoot', 'PackageRegistration'],
    count: 1,
    items: [{ '@id': pageUrl, count: items.length, lower, upper, items }],
  })
}

async function handleRegistrationLeaf(
  request: Request,
  registry: Registry,
  rawId: string,
  rawLeaf: string,
): Promise<Response> {
  const { idLower } = validateNuGetId(decodeSegment(rawId, 'package'))
  const leafName = decodeSegment(rawLeaf, 'version')
  if (!leafName.endsWith('.json')) throw new HttpError(404, 'Not found')
  const { normalizedLower: versionLower } = parseNuGetVersion(leafName.slice(0, -5))

  const pkg = await registry.get(idLower)
  const release = pkg?.releases.find((r) => r.version === versionLower)
  if (!pkg || !release) {
    throw new HttpError(404, 'Package version not found')
  }

  return jsonWithEtag(request, {
    '@id': `${registry.base}/v3/registration/${idLower}/${versionLower}.json`,
    listed: !release.yanked,
    packageContent: `${registry.base}/v3-flatcontainer/${idLower}/${versionLower}/${idLower}.${versionLower}.nupkg`,
    published: release.createdAt,
    registration: `${registry.base}/v3/registration/${idLower}/index.json`,
    catalogEntry: buildCatalogEntry(registry, pkg, release),
  })
}

function parsePagination(url: URL): { skip: number; take: number; includePrerelease: boolean } {
  const includePrerelease = (url.searchParams.get('prerelease') ?? '').toLowerCase() === 'true'
  const rawSkip = url.searchParams.get('skip') ?? '0'
  const rawTake = url.searchParams.get('take') ?? '20'
  if (!/^\d+$/.test(rawSkip) || !/^\d+$/.test(rawTake)) {
    throw new HttpError(400, 'Invalid pagination parameters')
  }
  return { skip: Number(rawSkip), take: Math.min(100, Number(rawTake)), includePrerelease }
}

async function handleSearch(request: Request, registry: Registry): Promise<Response> {
  const url = new URL(request.url)
  const q = (url.searchParams.get('q') ?? '').trim().toLowerCase()
  const { skip, take, includePrerelease } = parsePagination(url)

  const packages = await registry.list()
  const results = packages
    .map((pkg) => buildSearchEntry(registry, pkg, q, includePrerelease))
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((a, b) => a.id.localeCompare(b.id))

  return Response.json(
    { totalHits: results.length, data: results.slice(skip, skip + take) },
    { headers: { 'cache-control': 'private, no-cache' } },
  )
}

async function handleAutocomplete(request: Request, registry: Registry): Promise<Response> {
  const url = new URL(request.url)
  const { skip, take, includePrerelease } = parsePagination(url)
  const rawId = url.searchParams.get('id')
  if (rawId !== null) {
    const { idLower } = validateNuGetId(rawId)
    const pkg = await registry.get(idLower)
    const versions = pkg
      ? sortedReleases(pkg)
          .filter((r) => !r.yanked && (includePrerelease || !isPrerelease(r.version)))
          .map((r) => metaOf(r).version ?? r.version)
      : []
    return Response.json(
      { totalHits: versions.length, data: versions.slice(skip, skip + take) },
      { headers: { 'cache-control': 'private, no-cache' } },
    )
  }

  const q = (url.searchParams.get('q') ?? '').trim().toLowerCase()
  const packages = await registry.list()
  const ids = packages
    .map((pkg) => {
      const eligible = sortedReleases(pkg).filter(
        (r) => !r.yanked && (includePrerelease || !isPrerelease(r.version)),
      )
      if (eligible.length === 0) return null
      const displayId = metaOf(eligible[eligible.length - 1]).id ?? pkg.name
      if (q.length > 0 && !displayId.toLowerCase().includes(q)) return null
      return displayId
    })
    .filter((id): id is string => id !== null)
    .sort((a, b) => a.localeCompare(b))

  return Response.json(
    { totalHits: ids.length, data: ids.slice(skip, skip + take) },
    { headers: { 'cache-control': 'private, no-cache' } },
  )
}

async function handlePublish(request: Request, registry: Registry): Promise<Response> {
  const contentType = request.headers.get('content-type') ?? ''
  const nupkgBytes = /^multipart\/form-data\b/i.test(contentType)
    ? (await readMultipart(request, registry, 'nuget')).file.data
    : await registry.ingest(request)
  const { metadata, nuspecBytes } = await inspectNupkg(nupkgBytes, registry.unpackedLimit)

  registry.require('publish', metadata.idLower)

  if (registry.can('read', metadata.idLower)) {
    const existing = await registry.get(metadata.idLower)
    if (existing?.releases.some((r) => r.version === metadata.versionLower)) {
      throw new HttpError(409, 'Package version already exists')
    }
  }

  await registry.publish({
    name: metadata.idLower,
    version: metadata.versionLower,
    metadata: {
      id: metadata.id,
      version: metadata.version,
      authors: metadata.authors,
      description: metadata.description,
      title: metadata.title,
      copyright: metadata.copyright,
      releaseNotes: metadata.releaseNotes,
      projectUrl: metadata.projectUrl,
      licenseExpression: metadata.licenseExpression,
      licenseUrl: metadata.licenseUrl,
      tags: metadata.tags,
      requireLicenseAcceptance: metadata.requireLicenseAcceptance,
      dependencyGroups: metadata.dependencyGroups,
    },
    files: [
      {
        name: `${metadata.idLower}.${metadata.versionLower}.nupkg`,
        data: nupkgBytes,
        contentType: 'application/octet-stream',
      },
      {
        name: `${metadata.idLower}.nuspec`,
        data: nuspecBytes,
        contentType: 'application/xml; charset=utf-8',
      },
    ],
  })

  return new Response(null, { status: 201 })
}

async function handleUnlist(
  registry: Registry,
  rawId: string,
  rawVersion: string,
  yanked: boolean,
): Promise<Response> {
  const { idLower } = validateNuGetId(decodeSegment(rawId, 'package'))
  const { normalizedLower: versionLower } = parseNuGetVersion(decodeSegment(rawVersion, 'version'))
  await registry.yank(idLower, versionLower, yanked)
  return new Response(null, { status: yanked ? 204 : 200 })
}

export const handle: Adapter = async (request, registry) => {
  const segments = splitPath(registry.path)
  const method = request.method
  const isRead = method === 'GET' || method === 'HEAD'

  if (
    (segments.length === 1 && segments[0] === 'index.json') ||
    (segments.length === 2 && segments[0] === 'v3' && segments[1] === 'index.json')
  ) {
    if (!isRead) throw new HttpError(405, 'Method not allowed', { allow: 'GET, HEAD' })
    return handleServiceIndex(request, registry)
  }

  if (segments.length === 1 && segments[0] === 'query') {
    if (!isRead) throw new HttpError(405, 'Method not allowed', { allow: 'GET, HEAD' })
    return handleSearch(request, registry)
  }

  if (segments.length === 1 && segments[0] === 'autocomplete') {
    if (!isRead) throw new HttpError(405, 'Method not allowed', { allow: 'GET, HEAD' })
    return handleAutocomplete(request, registry)
  }

  if (
    segments.length === 0 ||
    (segments.length === 3 && segments[0] === 'api' && segments[1] === 'v2' && segments[2] === 'package') ||
    (segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'v2' &&
      segments[2] === 'package' &&
      segments[3] === '')
  ) {
    if (method !== 'PUT') throw new HttpError(405, 'Method not allowed', { allow: 'PUT' })
    return handlePublish(request, registry)
  }

  if (segments.length === 5 && segments[0] === 'api' && segments[1] === 'v2' && segments[2] === 'package') {
    if (method === 'DELETE') return handleUnlist(registry, segments[3], segments[4], true)
    if (method === 'POST') return handleUnlist(registry, segments[3], segments[4], false)
    throw new HttpError(405, 'Method not allowed', { allow: 'DELETE, POST' })
  }

  if (segments[0] === 'v3-flatcontainer') {
    if (segments.length === 3 && segments[2] === 'index.json') {
      if (!isRead) throw new HttpError(405, 'Method not allowed', { allow: 'GET, HEAD' })
      return handleFlatContainerVersions(request, registry, segments[1])
    }
    if (segments.length === 4) {
      if (!isRead) throw new HttpError(405, 'Method not allowed', { allow: 'GET, HEAD' })
      return handleFlatContainerFile(registry, segments[1], segments[2], segments[3])
    }
    throw new HttpError(404, 'Not found')
  }

  if (segments[0] === 'v3' && segments[1] === 'registration') {
    if (segments.length === 4 && segments[3] === 'index.json') {
      if (!isRead) throw new HttpError(405, 'Method not allowed', { allow: 'GET, HEAD' })
      return handleRegistrationIndex(request, registry, segments[2])
    }
    if (segments.length === 4) {
      if (!isRead) throw new HttpError(405, 'Method not allowed', { allow: 'GET, HEAD' })
      return handleRegistrationLeaf(request, registry, segments[2], segments[3])
    }
    throw new HttpError(404, 'Not found')
  }

  throw new HttpError(404, 'Not found')
}
