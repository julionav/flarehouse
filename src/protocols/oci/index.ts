import { HttpError, type Adapter, type PackageInfo, type Registry } from '../../contract.ts'
import { hex, matches, readBytes } from '../../core/http.ts'
import { handleBlob, handleUploadSession, handleUploadStart } from './blobs.ts'
import {
  mapOciError,
  methodNotAllowed,
  ociBaseOk,
  ociEmpty,
  OciError,
  ociHeaders,
  ociJson,
  type OciErrorCode,
} from './errors.ts'
import {
  MAX_MANIFEST_BYTES,
  OCI_INDEX_MEDIA_TYPE,
  parseAndValidateManifest,
  verifyReferencesInRepo,
} from './manifest.ts'
import { mountPath, parseOciRoute, parsePagination, queryParams, type ManifestReference } from './route.ts'

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function paginate(
  sortedItems: readonly string[],
  n: number | undefined,
  last: string | undefined,
  linkPath: string,
): { readonly items: string[]; readonly link?: string } {
  const filtered = last === undefined ? [...sortedItems] : sortedItems.filter((item) => item > last)
  if (n === undefined) return { items: filtered }
  const page = filtered.slice(0, n)
  const link =
    n > 0 && filtered.length > n
      ? `<${linkPath}?n=${n}&last=${encodeURIComponent(page[page.length - 1]!)}>; rel="next"`
      : undefined
  return { items: page, link }
}

async function handleCatalog(
  request: Request,
  registry: Registry,
  params: URLSearchParams | null,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return methodNotAllowed(['GET', 'HEAD'])
  }
  const { n, last } = parsePagination(params)
  const packages = await registry.list()
  const names = packages.map((pkg) => pkg.name).sort(compareLex)
  const { items, link } = paginate(names, n, last, `${mountPath(registry.base)}/_catalog`)
  return ociJson(
    { repositories: items },
    200,
    link ? { link } : undefined,
    'application/json; charset=utf-8',
    request.method === 'HEAD',
  )
}

async function handleTagsList(
  request: Request,
  registry: Registry,
  name: string,
  params: URLSearchParams | null,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return methodNotAllowed(['GET', 'HEAD'])
  }
  const { n, last } = parsePagination(params)
  registry.require('read', name)
  const pkg = await registry.get(name)
  if (!pkg) {
    throw new OciError(404, 'NAME_UNKNOWN', 'Repository name not known to registry')
  }
  const manifestVersions = new Set<string>()
  for (let i = 0; i < pkg.releases.length; i++) {
    const release = pkg.releases[i]!
    if (release.files.some((file) => file.name === 'manifest')) {
      manifestVersions.add(release.version)
    }
  }
  const allTags: string[] = []
  for (const [tag, target] of Object.entries(pkg.tags)) {
    if (manifestVersions.has(target)) allTags.push(tag)
  }
  allTags.sort(compareLex)
  const { items, link } = paginate(allTags, n, last, `${mountPath(registry.base)}/${name}/tags/list`)
  return ociJson(
    { name, tags: items },
    200,
    link ? { link } : undefined,
    'application/json; charset=utf-8',
    request.method === 'HEAD',
  )
}

function resolveTagManifest(pkg: PackageInfo | null, tag: string) {
  if (!pkg) return null
  const digest = pkg.tags[tag]
  if (!digest) return null
  for (let i = 0; i < pkg.releases.length; i++) {
    const release = pkg.releases[i]!
    if (release.version !== digest) continue
    const file = release.files.find((item) => item.name === 'manifest')
    if (!file) return null
    return { digest, release, file }
  }
  return null
}

async function downloadManifest(
  request: Request,
  registry: Registry,
  name: string,
  digest: string,
  contentType?: string,
): Promise<Response> {
  let upstream: Response
  try {
    upstream = await registry.download(name, digest, 'manifest')
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      throw new OciError(404, 'MANIFEST_UNKNOWN', 'Manifest unknown to registry')
    }
    throw error
  }

  const headers = ociHeaders(upstream.headers)
  headers.set('docker-content-digest', digest)
  if (contentType && upstream.status === 200) {
    headers.set('content-type', contentType)
  }
  headers.delete('content-disposition')

  if (request.method === 'HEAD') {
    if (upstream.body) await upstream.body.cancel().catch(() => {})
    return new Response(null, { status: upstream.status, statusText: upstream.statusText, headers })
  }
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  })
}

async function handleManifestGet(
  request: Request,
  registry: Registry,
  name: string,
  reference: ManifestReference,
): Promise<Response> {
  registry.require('read', name)

  // Fast path for digest pulls: hit download/BlobCache directly without a duplicate registry.get().
  if (reference.kind === 'digest') {
    return downloadManifest(request, registry, name, reference.digest)
  }

  const pkg = await registry.get(name)
  const resolved = resolveTagManifest(pkg, reference.tag)
  if (!resolved) {
    throw new OciError(404, 'MANIFEST_UNKNOWN', 'Manifest unknown to registry')
  }

  // Fast path for HEAD by tag: serve directly from resolved FileInfo without a second store read.
  if (request.method === 'HEAD') {
    const etag = `"${resolved.file.sha256}"`
    if (matches(request, etag)) {
      return ociEmpty(304, { etag, 'docker-content-digest': resolved.digest })
    }
    return ociEmpty(200, {
      'content-type': resolved.file.contentType,
      'content-length': String(resolved.file.size),
      'accept-ranges': 'bytes',
      etag,
      'x-checksum-sha256': resolved.file.sha256,
      'docker-content-digest': resolved.digest,
      'cache-control': 'private, no-store',
    })
  }

  return downloadManifest(request, registry, name, resolved.digest, resolved.file.contentType)
}

async function handleManifestPut(
  request: Request,
  registry: Registry,
  name: string,
  reference: ManifestReference,
): Promise<Response> {
  registry.require('publish', name)
  const rawBytes = await readBytes(request, MAX_MANIFEST_BYTES)
  const digest = `sha256:${await hex('SHA-256', rawBytes)}`

  if (reference.kind === 'digest' && reference.digest !== digest) {
    throw new OciError(400, 'DIGEST_INVALID', 'Manifest digest does not match reference')
  }

  const parsed = await parseAndValidateManifest(rawBytes, request.headers.get('content-type'), digest)

  // Verify every referenced config/layer blob or child manifest exists in this repository.
  const pkg = await registry.get(name)
  verifyReferencesInRepo(parsed, pkg)

  const existingRelease = pkg?.releases.find((item) => item.version === digest)
  const existingManifestFile = existingRelease?.files.find((file) => file.name === 'manifest')

  if (existingRelease && !existingManifestFile) {
    throw new OciError(409, 'MANIFEST_INVALID', 'Digest already exists as a blob in this repository')
  }

  const metadata: Record<string, unknown> = {
    kind: 'manifest',
    digest,
    mediaType: parsed.mediaType,
    size: rawBytes.byteLength,
  }
  if (parsed.artifactType) metadata.artifactType = parsed.artifactType
  if (parsed.subject) metadata.subject = parsed.subject
  if (parsed.annotations) metadata.annotations = parsed.annotations

  if (!existingManifestFile) {
    await registry.publish({
      name,
      version: digest,
      metadata,
      files: [{ name: 'manifest', data: rawBytes, contentType: parsed.mediaType }],
      // Re-evaluate the tag if the digest first appears during a CAS retry.
      ...(reference.kind === 'tag' ? { retagExisting: true, tags: () => ({ [reference.tag]: digest }) } : {}),
    })
  } else if (reference.kind === 'tag' && pkg?.tags[reference.tag] !== digest) {
    await registry.tag(name, reference.tag, digest)
  }

  const extraHeaders: Record<string, string> = {
    location: `${mountPath(registry.base)}/${name}/manifests/${digest}`,
    'docker-content-digest': digest,
  }
  if (parsed.subject) {
    extraHeaders['oci-subject'] = parsed.subject
  }
  return ociEmpty(201, extraHeaders)
}

async function handleManifestDelete(
  registry: Registry,
  name: string,
  reference: ManifestReference,
): Promise<Response> {
  if (reference.kind === 'digest') {
    throw new OciError(405, 'UNSUPPORTED', 'Manifests are immutable and cannot be deleted', {
      allow: 'GET, HEAD, PUT',
    })
  }
  registry.require('manage', name)
  registry.require('read', name)
  const pkg = await registry.get(name)
  if (!pkg || !pkg.tags[reference.tag]) {
    throw new OciError(404, 'MANIFEST_UNKNOWN', 'Tag unknown to registry')
  }
  await registry.tag(name, reference.tag, null)
  return ociEmpty(202)
}

async function handleManifest(
  request: Request,
  registry: Registry,
  name: string,
  reference: ManifestReference,
): Promise<Response> {
  switch (request.method) {
    case 'GET':
    case 'HEAD':
      return handleManifestGet(request, registry, name, reference)
    case 'PUT':
      return handleManifestPut(request, registry, name, reference)
    case 'DELETE':
      return handleManifestDelete(registry, name, reference)
    default:
      return methodNotAllowed(['GET', 'HEAD', 'PUT', 'DELETE'])
  }
}

async function handleReferrers(
  request: Request,
  registry: Registry,
  name: string,
  digest: string,
  params: URLSearchParams | null,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return methodNotAllowed(['GET', 'HEAD'])
  }
  registry.require('read', name)
  const pkg = await registry.get(name)
  const filterArtifactType = params?.get('artifactType') ?? null

  const descriptors: {
    mediaType: string
    digest: string
    size: number
    artifactType?: string
    annotations?: Record<string, unknown>
  }[] = []
  for (const release of pkg?.releases ?? []) {
    if (release.metadata.kind !== 'manifest' || release.metadata.subject !== digest) continue
    const file = release.files.find((item) => item.name === 'manifest')
    if (!file) continue
    const artifactType =
      typeof release.metadata.artifactType === 'string' ? release.metadata.artifactType : undefined
    if (filterArtifactType !== null && artifactType !== filterArtifactType) continue
    const rawAnn = release.metadata.annotations
    const annotations =
      rawAnn && typeof rawAnn === 'object' && !Array.isArray(rawAnn)
        ? (rawAnn as Record<string, unknown>)
        : undefined
    descriptors.push({
      mediaType: file.contentType,
      digest: release.version,
      size: file.size,
      ...(artifactType ? { artifactType } : {}),
      ...(annotations ? { annotations } : {}),
    })
  }
  descriptors.sort((a, b) => compareLex(a.digest, b.digest))

  return ociJson(
    { schemaVersion: 2, mediaType: OCI_INDEX_MEDIA_TYPE, manifests: descriptors },
    200,
    filterArtifactType !== null ? { 'oci-filters-applied': 'artifactType' } : undefined,
    OCI_INDEX_MEDIA_TYPE,
    request.method === 'HEAD',
  )
}

export const handle: Adapter = async (request, registry) => {
  let notFoundCode: OciErrorCode | undefined
  try {
    const route = parseOciRoute(registry.path)

    switch (route.kind) {
      case 'base':
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return methodNotAllowed(['GET', 'HEAD'])
        }
        return ociBaseOk(request.method === 'HEAD')

      case 'catalog':
        return await handleCatalog(request, registry, queryParams(request.url))

      case 'tags':
        notFoundCode = 'NAME_UNKNOWN'
        return await handleTagsList(request, registry, route.name, queryParams(request.url))

      case 'upload-start':
        notFoundCode = 'BLOB_UPLOAD_UNKNOWN'
        return await handleUploadStart(request, registry, route.name, queryParams(request.url))

      case 'upload-session':
        notFoundCode = 'BLOB_UPLOAD_UNKNOWN'
        return await handleUploadSession(request, registry, route.name, route.id, queryParams(request.url))

      case 'blob':
        notFoundCode = 'BLOB_UNKNOWN'
        return await handleBlob(request, registry, route.name, route.digest)

      case 'manifest':
        notFoundCode = 'MANIFEST_UNKNOWN'
        return await handleManifest(request, registry, route.name, route.reference)

      case 'referrers':
        return await handleReferrers(request, registry, route.name, route.digest, queryParams(request.url))
    }
  } catch (error) {
    return mapOciError(error, { notFoundCode })
  }
}
