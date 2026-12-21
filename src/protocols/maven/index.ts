import { HttpError, type Adapter, type Registry } from '../../contract'
import type { Artifact } from '../../core/files'
import { hex, matches, readBytes } from '../../core/http'
import { md5Hex } from './md5'
import {
  contentTypeForMavenFile,
  isZipArtifact,
  parseMavenPath,
  parseUploadedChecksum,
  type ChecksumAlgorithm,
  type MavenRoute,
} from './path'
import { renderMavenMetadata } from './metadata'
import { parsePom, validateUploadedMetadataXml } from './xml'
import { inspectZip } from '../../core/zip'

const utf8 = new TextEncoder()
const MAX_METADATA_BYTES = 512 * 1024
const MAX_CHECKSUM_BYTES = 512

async function computeChecksum(algo: ChecksumAlgorithm, data: Uint8Array): Promise<string> {
  if (algo === 'md5') return md5Hex(data)
  if (algo === 'sha1') return hex('SHA-1', data)
  if (algo === 'sha256') return hex('SHA-256', data)
  return hex('SHA-512', data)
}

async function computeAllChecksums(data: Artifact): Promise<Record<ChecksumAlgorithm, string>> {
  if (!(data instanceof Uint8Array)) {
    const digest = (name: string) =>
      Array.from(data.hashes.get(name)!, (b) => b.toString(16).padStart(2, '0')).join('')
    return { md5: digest('md5'), sha1: digest('sha1'), sha256: data.sha256, sha512: digest('sha512') }
  }
  const [sha1, sha256, sha512] = await Promise.all([
    hex('SHA-1', data),
    hex('SHA-256', data),
    hex('SHA-512', data),
  ])
  return {
    md5: md5Hex(data),
    sha1,
    sha256,
    sha512,
  }
}

async function respondWithEtag(request: Request, body: string, contentType: string): Promise<Response> {
  const bytes = utf8.encode(body)
  const etag = `"${await hex('SHA-256', bytes)}"`
  const headers = {
    'content-type': contentType,
    'content-length': String(bytes.byteLength),
    etag,
    'cache-control': 'private, no-cache',
  }
  if (matches(request, etag)) {
    return new Response(null, { status: 304, headers })
  }
  return new Response(bytes, { status: 200, headers })
}

async function handleGetMetadata(
  request: Request,
  registry: Registry,
  route: Extract<MavenRoute, { kind: 'metadata' }>,
): Promise<Response> {
  const pkg = await registry.get(route.packageName)
  if (!pkg || pkg.releases.every((r) => r.yanked)) {
    throw new HttpError(404, 'Artifact metadata not found')
  }
  const xml = renderMavenMetadata(route.groupId, route.artifactId, pkg.releases, pkg.updatedAt)
  if (!route.checksum) {
    return respondWithEtag(request, xml, 'application/xml; charset=utf-8')
  }
  const digest = await computeChecksum(route.checksum, utf8.encode(xml))
  return respondWithEtag(request, digest, 'text/plain; charset=utf-8')
}

async function handlePutMetadata(
  request: Request,
  registry: Registry,
  route: Extract<MavenRoute, { kind: 'metadata' }>,
): Promise<Response> {
  registry.require('publish', route.packageName)
  if (route.checksum) {
    const bytes = await readBytes(request, MAX_CHECKSUM_BYTES)
    parseUploadedChecksum(bytes, route.checksum)
    return new Response(null, { status: 200 })
  }
  const bytes = await readBytes(request, MAX_METADATA_BYTES)
  validateUploadedMetadataXml(bytes, route.groupId, route.artifactId)
  return new Response(null, { status: 200 })
}

async function handleGetArtifact(
  request: Request,
  registry: Registry,
  route: Extract<MavenRoute, { kind: 'artifact' }>,
): Promise<Response> {
  if (!route.checksum) {
    return registry.download(route.packageName, route.version, route.filename)
  }

  try {
    return await registry.download(route.packageName, route.version, route.filename)
  } catch (error) {
    if (error instanceof HttpError && error.status === 404 && route.checksum === 'sha256') {
      const pkg = await registry.get(route.packageName)
      const file = pkg?.releases
        .find((r) => r.version === route.version)
        ?.files.find((f) => f.name === route.baseFilename)
      if (file) {
        return respondWithEtag(request, file.sha256, 'text/plain; charset=utf-8')
      }
    }
    throw error
  }
}

async function handlePutArtifactChecksum(
  request: Request,
  registry: Registry,
  route: Extract<MavenRoute, { kind: 'artifact' }> & { checksum: ChecksumAlgorithm },
): Promise<Response> {
  registry.require('publish', route.packageName)
  const bytes = await readBytes(request, MAX_CHECKSUM_BYTES)
  const uploadedDigest = parseUploadedChecksum(bytes, route.checksum)

  if (registry.can('read', route.packageName)) {
    const pkg = await registry.get(route.packageName)
    const release = pkg?.releases.find((r) => r.version === route.version)
    const baseFile = release?.files.find((f) => f.name === route.baseFilename)
    if (!baseFile) {
      throw new HttpError(404, 'Base artifact must be uploaded before its checksum')
    }
    if (route.checksum === 'sha256') {
      if (uploadedDigest !== baseFile.sha256) {
        throw new HttpError(400, 'Uploaded sha256 checksum does not match artifact')
      }
      return new Response(null, { status: 200 })
    }
    const sidecar = release?.files.find((f) => f.name === route.filename)
    if (sidecar) {
      const expectedHash = await hex('SHA-256', utf8.encode(uploadedDigest))
      if (expectedHash !== sidecar.sha256) {
        throw new HttpError(400, `Uploaded ${route.checksum} checksum does not match artifact`)
      }
      return new Response(null, { status: 200 })
    }
  }

  // Publish-only token without read grant: checksum sidecars are always generated
  // server-side when the base artifact is uploaded, so never overwrite them here.
  return new Response(null, { status: 200 })
}

async function handlePutArtifact(
  request: Request,
  registry: Registry,
  route: Extract<MavenRoute, { kind: 'artifact' }>,
): Promise<Response> {
  if (route.checksum) {
    return handlePutArtifactChecksum(
      request,
      registry,
      route as Extract<MavenRoute, { kind: 'artifact' }> & { checksum: ChecksumAlgorithm },
    )
  }

  registry.require('publish', route.packageName)
  const filename = route.baseFilename.toLowerCase()
  const data =
    filename.endsWith('.pom') || filename.endsWith('.module')
      ? await readBytes(request, MAX_METADATA_BYTES)
      : await registry.ingest(request)
  if (data.byteLength === 0) {
    throw new HttpError(400, 'Empty artifact upload')
  }

  let metadata: Record<string, unknown> = {
    groupId: route.groupId,
    artifactId: route.artifactId,
    version: route.version,
  }

  if (data instanceof Uint8Array && filename.endsWith('.pom')) {
    const pom = parsePom(data, route.groupId, route.artifactId, route.version)
    metadata = {
      groupId: pom.groupId,
      artifactId: pom.artifactId,
      version: pom.version,
      packaging: pom.packaging,
      ...(pom.name ? { name: pom.name } : {}),
      ...(pom.description ? { description: pom.description } : {}),
      dependencies: pom.dependencies,
    }
  } else if (data instanceof Uint8Array && filename.endsWith('.module')) {
    try {
      const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new HttpError(400, 'Invalid Gradle module metadata')
      }
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(400, 'Invalid Gradle module metadata JSON')
    }
  } else if (isZipArtifact(route.baseFilename)) {
    await inspectZip(data, 8192, registry.unpackedLimit)
  }

  if (registry.can('read', route.packageName)) {
    const existing = await registry.get(route.packageName)
    const release = existing?.releases.find((r) => r.version === route.version)
    if (release?.files.some((f) => f.name === route.baseFilename)) {
      throw new HttpError(409, 'Artifact file already exists')
    }
  }

  const checksums = await computeAllChecksums(data)
  const files = [
    {
      name: route.baseFilename,
      data,
      contentType: contentTypeForMavenFile(route.baseFilename),
    },
    ...(Object.entries(checksums) as [ChecksumAlgorithm, string][]).map(([algo, digest]) => ({
      name: `${route.baseFilename}.${algo}`,
      data: utf8.encode(digest),
      contentType: 'text/plain; charset=utf-8',
    })),
  ]

  await registry.publish({
    name: route.packageName,
    version: route.version,
    metadata,
    files,
    append: true,
  })

  return new Response(null, { status: 201 })
}

export const handle: Adapter = async (request, registry) => {
  const route = parseMavenPath(registry.path)
  const method = request.method
  const isRead = method === 'GET' || method === 'HEAD'

  if (route.kind === 'metadata') {
    if (isRead) return handleGetMetadata(request, registry, route)
    if (method === 'PUT') return handlePutMetadata(request, registry, route)
    throw new HttpError(405, 'Method not allowed', { allow: 'GET, HEAD, PUT' })
  }

  if (isRead) return handleGetArtifact(request, registry, route)
  if (method === 'PUT') return handlePutArtifact(request, registry, route)
  throw new HttpError(405, 'Method not allowed', { allow: 'GET, HEAD, PUT' })
}
