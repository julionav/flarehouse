import { OciError } from './errors.ts'

export const MAX_REPO_NAME_LENGTH = 255
export const MAX_TAG_LENGTH = 128

const REPO_SEGMENT_RE = /^[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*$/
const DIGEST_RE = /^sha256:[a-f0-9]{64}$/
const TAG_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/
const UPLOAD_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/
const CONTENT_RANGE_RE = /^(\d+)-(\d+)$/
const PAGINATION_INT_RE = /^\d+$/

export function isReservedSegment(value: string): boolean {
  return value === 'prototype' || Object.hasOwn(Object.prototype, value)
}

export function validateRepoName(name: string): string {
  if (
    name.length === 0 ||
    name.length > MAX_REPO_NAME_LENGTH ||
    name.charCodeAt(0) === 47 ||
    name.charCodeAt(name.length - 1) === 47 ||
    name.includes('//') ||
    name.includes('%')
  ) {
    throw new OciError(400, 'NAME_INVALID', 'Invalid repository name')
  }
  let start = 0
  while (start <= name.length) {
    const slash = name.indexOf('/', start)
    const part = slash === -1 ? name.slice(start) : name.slice(start, slash)
    if (!REPO_SEGMENT_RE.test(part) || isReservedSegment(part)) {
      throw new OciError(400, 'NAME_INVALID', 'Invalid repository name')
    }
    if (slash === -1) break
    start = slash + 1
  }
  return name
}

export function validateDigest(digest: string): string {
  if (digest.length !== 71 || !DIGEST_RE.test(digest)) {
    throw new OciError(400, 'DIGEST_INVALID', 'Invalid or unsupported digest; sha256 required')
  }
  return digest
}

export function validateTag(tag: string): string {
  if (tag.length === 0 || tag.length > MAX_TAG_LENGTH || !TAG_RE.test(tag) || isReservedSegment(tag)) {
    throw new OciError(400, 'TAG_INVALID', 'Invalid tag name')
  }
  return tag
}

export type ManifestReference =
  | { readonly kind: 'digest'; readonly digest: string }
  | { readonly kind: 'tag'; readonly tag: string }

export function parseReference(reference: string): ManifestReference {
  if (reference.includes(':')) {
    return { kind: 'digest', digest: validateDigest(reference) }
  }
  return { kind: 'tag', tag: validateTag(reference) }
}

export function validateUploadId(id: string): string {
  if (!UPLOAD_ID_RE.test(id) || id === '.' || id === '..' || isReservedSegment(id)) {
    throw new OciError(404, 'BLOB_UPLOAD_UNKNOWN', 'Unknown upload session')
  }
  return id
}

export function parseContentRange(header: string): {
  readonly start: number
  readonly end: number
  readonly length: number
} {
  const match = CONTENT_RANGE_RE.exec(header.trim())
  if (!match) {
    throw new OciError(400, 'BLOB_UPLOAD_INVALID', 'Invalid Content-Range header')
  }
  const start = Number(match[1])
  const end = Number(match[2])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) {
    throw new OciError(400, 'BLOB_UPLOAD_INVALID', 'Invalid Content-Range bounds')
  }
  const length = end - start + 1
  if (!Number.isSafeInteger(length)) {
    throw new OciError(400, 'SIZE_INVALID', 'Invalid Content-Range length')
  }
  return { start, end, length }
}

export function queryParams(rawUrl: string): URLSearchParams | null {
  const idx = rawUrl.indexOf('?')
  if (idx === -1) return null
  return new URLSearchParams(rawUrl.slice(idx + 1))
}

export function parsePagination(params: URLSearchParams | null): {
  readonly n: number | undefined
  readonly last: string | undefined
} {
  if (!params) return { n: undefined, last: undefined }
  const rawN = params.get('n')
  let n: number | undefined
  if (rawN !== null) {
    if (!PAGINATION_INT_RE.test(rawN)) {
      throw new OciError(400, 'UNSUPPORTED', 'Invalid pagination parameter n')
    }
    const parsed = Number(rawN)
    if (!Number.isSafeInteger(parsed)) {
      throw new OciError(400, 'UNSUPPORTED', 'Invalid pagination parameter n')
    }
    n = parsed
  }
  const last = params.get('last') ?? undefined
  return { n, last }
}

export function mountPath(base: string): string {
  const schemeEnd = base.indexOf('://')
  if (schemeEnd !== -1) {
    const slash = base.indexOf('/', schemeEnd + 3)
    if (slash === -1) return ''
    const path = base.slice(slash)
    return path.endsWith('/') ? path.slice(0, -1) : path
  }
  const pathname = new URL(base).pathname
  return pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
}

export type OciRoute =
  | { readonly kind: 'base' }
  | { readonly kind: 'catalog' }
  | { readonly kind: 'tags'; readonly name: string }
  | { readonly kind: 'upload-start'; readonly name: string }
  | { readonly kind: 'upload-session'; readonly name: string; readonly id: string }
  | { readonly kind: 'blob'; readonly name: string; readonly digest: string }
  | { readonly kind: 'manifest'; readonly name: string; readonly reference: ManifestReference }
  | { readonly kind: 'referrers'; readonly name: string; readonly digest: string }

// O(1) suffix-based OCI route parser (no backtracking regexes on repository paths).
export function parseOciRoute(rawPath: string): OciRoute {
  if (
    rawPath.includes('\0') ||
    rawPath.includes('\\') ||
    rawPath.includes('\r') ||
    rawPath.includes('\n') ||
    rawPath.includes('%') ||
    rawPath.includes('//')
  ) {
    throw new OciError(400, 'NAME_INVALID', 'Invalid request path')
  }
  if (rawPath === '/' || rawPath === '') {
    return { kind: 'base' }
  }
  if (rawPath.charCodeAt(0) !== 47) {
    throw new OciError(400, 'NAME_INVALID', 'Invalid request path')
  }
  if (rawPath === '/_catalog') {
    return { kind: 'catalog' }
  }

  // /<name>/blobs/uploads/ or /<name>/blobs/uploads
  if (rawPath.endsWith('/blobs/uploads/') && rawPath.length > '/blobs/uploads/'.length + 1) {
    return { kind: 'upload-start', name: validateRepoName(rawPath.slice(1, -'/blobs/uploads/'.length)) }
  }
  if (rawPath.endsWith('/blobs/uploads') && rawPath.length > '/blobs/uploads'.length + 1) {
    return { kind: 'upload-start', name: validateRepoName(rawPath.slice(1, -'/blobs/uploads'.length)) }
  }

  // /<name>/tags/list
  if (rawPath.endsWith('/tags/list') && rawPath.length > '/tags/list'.length + 1) {
    return { kind: 'tags', name: validateRepoName(rawPath.slice(1, -'/tags/list'.length)) }
  }

  const lastSlash = rawPath.lastIndexOf('/')
  if (lastSlash <= 0 || lastSlash === rawPath.length - 1) {
    throw new OciError(404, 'NAME_UNKNOWN', 'Unsupported OCI endpoint')
  }
  const tail = rawPath.slice(lastSlash + 1)
  const prefix = rawPath.slice(0, lastSlash)

  if (prefix.endsWith('/blobs/uploads') && prefix.length > '/blobs/uploads'.length + 1) {
    const repo = prefix.slice(1, -'/blobs/uploads'.length)
    return {
      kind: 'upload-session',
      name: validateRepoName(repo),
      id: validateUploadId(tail),
    }
  }
  if (prefix.endsWith('/blobs') && prefix.length > '/blobs'.length + 1) {
    const repo = prefix.slice(1, -'/blobs'.length)
    return {
      kind: 'blob',
      name: validateRepoName(repo),
      digest: validateDigest(tail),
    }
  }
  if (prefix.endsWith('/manifests') && prefix.length > '/manifests'.length + 1) {
    const repo = prefix.slice(1, -'/manifests'.length)
    return {
      kind: 'manifest',
      name: validateRepoName(repo),
      reference: parseReference(tail),
    }
  }
  if (prefix.endsWith('/referrers') && prefix.length > '/referrers'.length + 1) {
    const repo = prefix.slice(1, -'/referrers'.length)
    return {
      kind: 'referrers',
      name: validateRepoName(repo),
      digest: validateDigest(tail),
    }
  }

  throw new OciError(404, 'NAME_UNKNOWN', 'Unsupported OCI endpoint')
}
