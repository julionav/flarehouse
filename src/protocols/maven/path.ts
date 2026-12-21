import { HttpError } from '../../contract'
import { packageName, segment } from '../../core/http'

export type ChecksumAlgorithm = 'md5' | 'sha1' | 'sha256' | 'sha512'

export const CHECKSUM_LENGTHS: Record<ChecksumAlgorithm, number> = {
  md5: 32,
  sha1: 40,
  sha256: 64,
  sha512: 128,
}

export type MavenRoute =
  | {
      kind: 'metadata'
      groupId: string
      artifactId: string
      packageName: string
      checksum?: ChecksumAlgorithm
    }
  | {
      kind: 'artifact'
      groupId: string
      artifactId: string
      packageName: string
      version: string
      filename: string
      baseFilename: string
      checksum?: ChecksumAlgorithm
    }

const GROUP_SEGMENT_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const ARTIFACT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/
const CHECKSUM_SUFFIXES: ChecksumAlgorithm[] = ['sha512', 'sha256', 'sha1', 'md5']

function decodeSegment(raw: string): string {
  if (raw.length === 0) throw new HttpError(400, 'Invalid repository path')
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    throw new HttpError(400, 'Invalid percent-encoding in path')
  }
  if (
    decoded.includes('/') ||
    decoded.includes('\\') ||
    decoded.includes('\0') ||
    decoded === '.' ||
    decoded === '..' ||
    decoded.includes('..') ||
    Object.hasOwn(Object.prototype, decoded) ||
    decoded === 'prototype'
  ) {
    throw new HttpError(400, 'Invalid repository path segment')
  }
  return decoded
}

function splitChecksum(filename: string): { base: string; checksum?: ChecksumAlgorithm } {
  for (const algo of CHECKSUM_SUFFIXES) {
    const suffix = `.${algo}`
    if (filename.endsWith(suffix)) {
      const base = filename.slice(0, -suffix.length)
      for (const nested of CHECKSUM_SUFFIXES) {
        if (base.endsWith(`.${nested}`)) {
          throw new HttpError(400, 'Nested checksum extensions are not allowed')
        }
      }
      return { base, checksum: algo }
    }
  }
  return { base: filename }
}

function validateGroupSegments(parts: string[]): string {
  if (parts.length === 0 || parts.length > 16) {
    throw new HttpError(400, 'Invalid Maven groupId')
  }
  for (const part of parts) {
    if (!GROUP_SEGMENT_PATTERN.test(part)) {
      throw new HttpError(400, 'Invalid Maven groupId segment')
    }
  }
  const groupId = parts.join('.')
  segment(groupId, 'groupId')
  return groupId
}

function validateArtifactId(value: string): string {
  if (!ARTIFACT_ID_PATTERN.test(value)) {
    throw new HttpError(400, 'Invalid Maven artifactId')
  }
  segment(value, 'artifactId')
  return value
}

function validateReleaseVersion(value: string): string {
  if (!VERSION_PATTERN.test(value)) {
    throw new HttpError(400, 'Invalid Maven version')
  }
  if (value.toLowerCase().endsWith('-snapshot')) {
    throw new HttpError(400, 'SNAPSHOT versions are not supported in a release repository')
  }
  segment(value, 'version')
  return value
}

export function parseMavenPath(rawPath: string): MavenRoute {
  if (!rawPath.startsWith('/') || rawPath === '/' || rawPath.endsWith('/')) {
    throw new HttpError(404, 'Not found')
  }
  const rawParts = rawPath.slice(1).split('/')
  if (rawParts.length < 3) {
    throw new HttpError(404, 'Not found')
  }
  const parts = rawParts.map(decodeSegment)
  const last = parts[parts.length - 1]
  const { base, checksum } = splitChecksum(last)

  if (base === 'maven-metadata.xml') {
    const artifactId = validateArtifactId(parts[parts.length - 2])
    const groupId = validateGroupSegments(parts.slice(0, -2))
    const canonicalName = packageName(`${groupId}/${artifactId}`)
    return {
      kind: 'metadata',
      groupId,
      artifactId,
      packageName: canonicalName,
      checksum,
    }
  }

  if (parts.length < 4) {
    throw new HttpError(404, 'Not found')
  }

  const version = validateReleaseVersion(parts[parts.length - 2])
  const artifactId = validateArtifactId(parts[parts.length - 3])
  const groupId = validateGroupSegments(parts.slice(0, -3))
  const canonicalName = packageName(`${groupId}/${artifactId}`)

  segment(base, 'filename')
  segment(last, 'filename')

  const requiredPrefix = `${artifactId}-${version}`
  if (
    base.length <= requiredPrefix.length ||
    (!base.startsWith(`${requiredPrefix}.`) && !base.startsWith(`${requiredPrefix}-`))
  ) {
    throw new HttpError(400, 'Artifact filename must match artifactId and version')
  }

  return {
    kind: 'artifact',
    groupId,
    artifactId,
    packageName: canonicalName,
    version,
    filename: last,
    baseFilename: base,
    checksum,
  }
}

export function parseUploadedChecksum(bytes: Uint8Array, algo: ChecksumAlgorithm): string {
  if (bytes.byteLength === 0 || bytes.byteLength > 512) {
    throw new HttpError(400, 'Invalid checksum payload')
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new HttpError(400, 'Invalid UTF-8 in checksum')
  }
  const trimmed = text.trim()
  const bsd = /^[A-Za-z0-9_-]+\s*\([^)]*\)\s*=\s*([0-9a-fA-F]+)$/.exec(trimmed)
  const token = bsd ? bsd[1] : (trimmed.split(/\s+/)[0] ?? '')
  const expectedLength = CHECKSUM_LENGTHS[algo]
  if (token.length !== expectedLength || !/^[0-9a-fA-F]+$/.test(token)) {
    throw new HttpError(400, `Invalid ${algo} checksum format`)
  }
  return token.toLowerCase()
}

export function contentTypeForMavenFile(filename: string): string {
  const lower = filename.toLowerCase()
  if (lower.endsWith('.pom') || lower.endsWith('.xml')) return 'application/xml; charset=utf-8'
  if (lower.endsWith('.jar') || lower.endsWith('.war') || lower.endsWith('.ear')) {
    return 'application/java-archive'
  }
  if (lower.endsWith('.module') || lower.endsWith('.json')) return 'application/json; charset=utf-8'
  if (lower.endsWith('.asc') || lower.endsWith('.txt')) return 'text/plain; charset=utf-8'
  return 'application/octet-stream'
}

export function isZipArtifact(filename: string): boolean {
  const lower = filename.toLowerCase()
  return (
    lower.endsWith('.jar') ||
    lower.endsWith('.war') ||
    lower.endsWith('.ear') ||
    lower.endsWith('.zip') ||
    lower.endsWith('.aar')
  )
}
