import { Predicate } from 'effect'
import { HttpError, type Adapter, type Registry } from '../../contract'
import { type Artifact, sha256Of, sliceBytes } from '../../core/files'
import { readMultipart } from '../../core/multipart'
import { hex, matches, segment } from '../../core/http'
import { inspectTarGzSdist, inspectWheelArchive, inspectZipSdist } from './archive'
import {
  decodeSegment,
  hasDistributionFiles,
  negotiateSimpleFormat,
  normalizePackageName,
  renderProjectSimpleHtml,
  renderProjectSimpleJson,
  renderRootSimpleHtml,
  renderRootSimpleJson,
  validateDistributionFile,
  validatePep440Version,
  validateSha256Field,
} from './model'

const utf8 = new TextEncoder()

function splitPath(path: string): string[] {
  const withoutLeading = path.startsWith('/') ? path.slice(1) : path
  const withoutTrailing = withoutLeading.endsWith('/') ? withoutLeading.slice(0, -1) : withoutLeading
  if (withoutTrailing.length === 0) return []
  return withoutTrailing.split('/')
}

function formString(form: FormData, key: string): string | undefined {
  const value = form.get(key)
  if (!Predicate.isString(value)) return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

async function handleRootSimple(request: Request, registry: Registry): Promise<Response> {
  const format = negotiateSimpleFormat(request.headers.get('accept'))
  const packages = (await registry.list()).filter(hasDistributionFiles)
  const body =
    format.kind === 'json' ? renderRootSimpleJson(packages) : renderRootSimpleHtml(registry.base, packages)
  const etag = `"${await hex('SHA-256', utf8.encode(body))}"`
  const headers = {
    'content-type': format.contentType,
    etag,
    vary: 'Accept',
    'cache-control': 'private, no-cache',
  }
  if (matches(request, etag)) {
    return new Response(null, { status: 304, headers })
  }
  return new Response(body, { status: 200, headers })
}

async function handleProjectSimple(request: Request, registry: Registry, rawName: string): Promise<Response> {
  const format = negotiateSimpleFormat(request.headers.get('accept'))
  const canonical = normalizePackageName(decodeSegment(rawName, 'package'))
  const pkg = await registry.get(canonical)
  if (!pkg || !hasDistributionFiles(pkg)) {
    throw new HttpError(404, 'Package not found')
  }
  const body =
    format.kind === 'json'
      ? renderProjectSimpleJson(registry.base, pkg)
      : renderProjectSimpleHtml(registry.base, pkg)
  const etag = `"${await hex('SHA-256', utf8.encode(body))}"`
  const headers = {
    'content-type': format.contentType,
    etag,
    vary: 'Accept',
    'cache-control': 'private, no-cache',
  }
  if (matches(request, etag)) {
    return new Response(null, { status: 304, headers })
  }
  return new Response(body, { status: 200, headers })
}

async function handleDownload(
  registry: Registry,
  rawName: string,
  rawVersion: string,
  rawFilename: string,
): Promise<Response> {
  const canonical = normalizePackageName(decodeSegment(rawName, 'package'))
  const version = validatePep440Version(decodeSegment(rawVersion, 'version'))
  const filename = segment(decodeSegment(rawFilename, 'filename'), 'filename')
  return registry.download(canonical, version, filename)
}

async function handleLegacyUpload(request: Request, registry: Registry): Promise<Response> {
  const { form, file } = await readMultipart(request, registry, 'pypi')

  const action = formString(form, ':action')
  if (action !== 'file_upload') {
    throw new HttpError(400, 'Unsupported or missing :action')
  }

  const rawName = formString(form, 'name')
  const rawVersion = formString(form, 'version')
  if (!rawName || !rawVersion) {
    throw new HttpError(400, 'Missing package name or version')
  }

  const canonical = normalizePackageName(rawName)
  // Some clients send the file first. Enforce the exact name before inspection or commit.
  registry.require('publish', canonical)
  const version = validatePep440Version(rawVersion)

  const fileBytes = file.data
  const prefix = await sliceBytes(fileBytes, 0, Math.min(2, fileBytes.byteLength))
  const {
    filename,
    contentType: fileContentType,
    kind,
  } = validateDistributionFile(file.name, canonical, version, prefix)

  const declaredSha256 = formString(form, 'sha256_digest')
  if (declaredSha256) {
    const expected = validateSha256Field(declaredSha256)
    const actual = await sha256Of(fileBytes)
    if (actual !== expected) {
      throw new HttpError(400, 'SHA-256 digest mismatch')
    }
  }

  const inspected =
    kind === 'wheel'
      ? await inspectWheelArchive(fileBytes, canonical, version, registry.unpackedLimit)
      : kind === 'sdist-targz'
        ? await inspectTarGzSdist(fileBytes, canonical, version, registry.unpackedLimit)
        : await inspectZipSdist(fileBytes, canonical, version, registry.unpackedLimit)

  const metadata: Record<string, unknown> = {}
  const requiresPython = formString(form, 'requires_python') ?? inspected.requiresPython
  if (requiresPython) metadata.requires_python = requiresPython
  const summary = formString(form, 'summary') ?? inspected.summary
  if (summary) metadata.summary = summary
  const license = formString(form, 'license')
  if (license) metadata.license = license
  const author = formString(form, 'author')
  if (author) metadata.author = author
  const authorEmail = formString(form, 'author_email')
  if (authorEmail) metadata.author_email = authorEmail
  const homePage = formString(form, 'home_page')
  if (homePage) metadata.home_page = homePage
  const metadataVersion = formString(form, 'metadata_version')
  if (metadataVersion) metadata.metadata_version = metadataVersion

  const files: Array<{ name: string; data: Artifact; contentType: string }> = [
    {
      name: filename,
      data: fileBytes,
      contentType: fileContentType,
    },
  ]

  // PEP 658 / PEP 714: store wheel METADATA sidecar alongside wheel for single-request resolution
  if (kind === 'wheel' && inspected.metadataBytes) {
    files.push({
      name: segment(`${filename}.metadata`, 'filename'),
      data: inspected.metadataBytes,
      contentType: 'text/plain; charset=utf-8',
    })
  }

  await registry.publish({
    name: canonical,
    version,
    metadata,
    append: true,
    files,
  })

  return Response.json({ ok: true }, { status: 200 })
}

export const handle: Adapter = async (request, registry) => {
  const segments = splitPath(registry.path)
  const method = request.method
  const isRead = method === 'GET' || method === 'HEAD'

  if (segments.length === 0 || (segments.length === 1 && segments[0] === 'legacy')) {
    if (method !== 'POST') {
      throw new HttpError(405, 'Method not allowed', { allow: 'POST' })
    }
    return handleLegacyUpload(request, registry)
  }

  if (segments.length === 1 && segments[0] === 'simple') {
    if (!isRead) throw new HttpError(405, 'Method not allowed', { allow: 'GET, HEAD' })
    return handleRootSimple(request, registry)
  }

  if (segments.length === 2 && segments[0] === 'simple') {
    if (!isRead) throw new HttpError(405, 'Method not allowed', { allow: 'GET, HEAD' })
    return handleProjectSimple(request, registry, segments[1])
  }

  if (segments.length === 4 && segments[0] === 'packages') {
    if (!isRead) throw new HttpError(405, 'Method not allowed', { allow: 'GET, HEAD' })
    return handleDownload(registry, segments[1], segments[2], segments[3])
  }

  throw new HttpError(404, 'Not found')
}
