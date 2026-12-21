import semver from 'semver'
import { HttpError } from '../../contract.ts'
import { isReservedName } from './http.ts'

const MAX_PACKAGE_NAME_LENGTH = 214
const MAX_VERSION_LENGTH = 128
const MAX_TAG_LENGTH = 128

// Strict npm package name segment: lowercase, starts with alphanumeric, allows . _ -
const NAME_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]*$/
const SIMPLE_CANONICAL_SEMVER_RE = /^(?:0|[1-9]\d{0,14})\.(?:0|[1-9]\d{0,14})\.(?:0|[1-9]\d{0,14})$/
const FORBIDDEN_UNSCOPED = new Set(['node_modules', 'favicon.ico'])
const MAX_ROUTE_CACHE_ENTRIES = 512
const MAX_CACHED_ROUTE_LENGTH = 256
const routeCache = new Map<string, NpmRoute>()

export type NpmRoute =
  | { readonly kind: 'root' }
  | { readonly kind: 'ping' }
  | { readonly kind: 'whoami' }
  | { readonly kind: 'search' }
  | { readonly kind: 'dist-tags'; readonly name: string }
  | { readonly kind: 'dist-tag'; readonly name: string; readonly tag: string }
  | { readonly kind: 'package'; readonly name: string }
  | { readonly kind: 'version'; readonly name: string; readonly spec: string }
  | { readonly kind: 'tarball'; readonly name: string; readonly version: string; readonly filename: string }
  | { readonly kind: 'immutable-rev'; readonly name: string }

export function splitPackageName(name: string): { readonly scope: string | null; readonly unscoped: string } {
  if (name.startsWith('@')) {
    const slash = name.indexOf('/')
    return { scope: name.slice(1, slash), unscoped: name.slice(slash + 1) }
  }
  return { scope: null, unscoped: name }
}

export function validatePackageName(name: string): string {
  if (name.length === 0 || name.length > MAX_PACKAGE_NAME_LENGTH) {
    throw new HttpError(400, 'Invalid package name length')
  }
  if (name.includes('..') || name.includes('\\') || name.includes('\0')) {
    throw new HttpError(400, 'Invalid package name')
  }

  if (name.startsWith('@')) {
    const slash = name.indexOf('/')
    if (slash <= 1 || slash !== name.lastIndexOf('/')) {
      throw new HttpError(400, 'Invalid scoped package name')
    }
    const scope = name.slice(1, slash)
    const pkg = name.slice(slash + 1)
    if (
      !NAME_SEGMENT_RE.test(scope) ||
      !NAME_SEGMENT_RE.test(pkg) ||
      isReservedName(scope) ||
      isReservedName(pkg) ||
      isReservedName(name)
    ) {
      throw new HttpError(400, 'Invalid scoped package name')
    }
    return name
  }

  if (
    name.includes('/') ||
    !NAME_SEGMENT_RE.test(name) ||
    isReservedName(name) ||
    FORBIDDEN_UNSCOPED.has(name)
  ) {
    throw new HttpError(400, 'Invalid package name')
  }
  return name
}

export function validateSemver(version: string): string {
  if (version.length === 0 || version.length > MAX_VERSION_LENGTH || isReservedName(version)) {
    throw new HttpError(400, 'Invalid semver version')
  }
  if (SIMPLE_CANONICAL_SEMVER_RE.test(version)) {
    return version
  }
  const parsed = semver.parse(version, { loose: false })
  if (!parsed) {
    throw new HttpError(400, 'Invalid semver version')
  }
  const canonical = parsed.build.length > 0 ? `${parsed.version}+${parsed.build.join('.')}` : parsed.version
  if (version !== canonical) {
    throw new HttpError(400, 'Version must be canonical semver')
  }
  return version
}

export function validateDistTag(tag: string): string {
  if (
    tag.length === 0 ||
    tag.length > MAX_TAG_LENGTH ||
    isReservedName(tag) ||
    tag.includes('/') ||
    tag.includes('\\') ||
    tag.includes('\0') ||
    tag.includes('%') ||
    /\s/.test(tag) ||
    encodeURIComponent(tag) !== tag
  ) {
    throw new HttpError(400, 'Invalid dist-tag name')
  }
  if (semver.validRange(tag) !== null) {
    throw new HttpError(400, 'Dist-tag must not be a valid semver range')
  }
  return tag
}

export function canonicalTarballFilename(name: string, version: string): string {
  const { unscoped } = splitPackageName(name)
  return `${unscoped}-${version}.tgz`
}

export function tarballUrlPrefix(base: string, name: string): string {
  const { scope, unscoped } = splitPackageName(name)
  if (scope !== null) {
    return `${base}/@${scope}/${unscoped}/-/`
  }
  return `${base}/${unscoped}/-/`
}

export function tarballUrl(base: string, name: string, filename: string): string {
  return `${tarballUrlPrefix(base, name)}${filename}`
}

function decodeSegment(raw: string, allowSingleSlash = false): string {
  if (raw.length === 0) {
    throw new HttpError(400, 'Empty path segment')
  }
  let decoded: string
  if (raw.includes('%')) {
    try {
      decoded = decodeURIComponent(raw)
    } catch {
      throw new HttpError(400, 'Malformed percent-encoding in URL path')
    }
  } else {
    decoded = raw
  }
  if (
    decoded.length === 0 ||
    decoded === '.' ||
    decoded === '..' ||
    decoded.includes('\0') ||
    decoded.includes('\\') ||
    decoded.includes('\r') ||
    decoded.includes('\n')
  ) {
    throw new HttpError(400, 'Invalid path segment')
  }
  if (!allowSingleSlash && decoded.includes('/')) {
    throw new HttpError(400, 'Unexpected encoded slash in path segment')
  }
  return decoded
}

function parsePackagePrefix(segments: readonly string[]): { readonly name: string; readonly rest: string[] } {
  const firstRaw = segments[0]
  if (firstRaw === undefined) {
    throw new HttpError(404, 'Not found')
  }
  const first = decodeSegment(firstRaw, true)
  if (first.startsWith('@')) {
    if (first.includes('/')) {
      const name = validatePackageName(first)
      return { name, rest: segments.slice(1) }
    }
    const scope = first.slice(1)
    if (!NAME_SEGMENT_RE.test(scope) || isReservedName(scope)) {
      throw new HttpError(400, 'Invalid scoped package name')
    }
    const secondRaw = segments[1]
    if (secondRaw === undefined) {
      throw new HttpError(404, 'Not found')
    }
    const second = decodeSegment(secondRaw, false)
    const name = validatePackageName(`${first}/${second}`)
    return { name, rest: segments.slice(2) }
  }
  if (first.includes('/')) {
    throw new HttpError(400, 'Invalid package name')
  }
  const name = validatePackageName(first)
  return { name, rest: segments.slice(1) }
}

function parseTarballFilename(
  name: string,
  filename: string,
): { readonly version: string; readonly filename: string } {
  if (
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes('..') ||
    !filename.endsWith('.tgz')
  ) {
    throw new HttpError(400, 'Invalid tarball filename')
  }
  const { unscoped } = splitPackageName(name)
  const prefix = `${unscoped}-`
  if (!filename.startsWith(prefix)) {
    throw new HttpError(400, 'Tarball filename does not match package name')
  }
  const rawVersion = filename.slice(prefix.length, -4)
  const version = validateSemver(rawVersion)
  return { version, filename }
}

function parseNpmRouteUncached(rawPath: string): NpmRoute {
  if (
    !rawPath.startsWith('/') ||
    rawPath.includes('\0') ||
    rawPath.includes('\\') ||
    rawPath.includes('\r') ||
    rawPath.includes('\n')
  ) {
    throw new HttpError(400, 'Invalid request path')
  }
  if (rawPath === '/') {
    return { kind: 'root' }
  }
  if (rawPath.endsWith('/') || rawPath.includes('//')) {
    throw new HttpError(400, 'Invalid request path')
  }

  const segments = rawPath.slice(1).split('/')

  // Registry system endpoints under /-/...
  if (segments[0] === '-') {
    if (segments.length === 2 && segments[1] === 'ping') {
      return { kind: 'ping' }
    }
    if (segments.length === 2 && segments[1] === 'whoami') {
      return { kind: 'whoami' }
    }
    if (segments.length === 3 && segments[1] === 'v1' && segments[2] === 'search') {
      return { kind: 'search' }
    }
    if (segments[1] === 'package' && segments.length >= 4) {
      const { name, rest } = parsePackagePrefix(segments.slice(2))
      if (rest.length === 1 && rest[0] === 'dist-tags') {
        return { kind: 'dist-tags', name }
      }
      if (rest.length === 2 && rest[0] === 'dist-tags') {
        const tag = validateDistTag(decodeSegment(rest[1]!, false))
        return { kind: 'dist-tag', name, tag }
      }
    }
    throw new HttpError(404, 'Not found')
  }

  const { name, rest } = parsePackagePrefix(segments)

  if (rest.length === 0) {
    return { kind: 'package', name }
  }

  if (rest.length === 1) {
    const spec = decodeSegment(rest[0]!, false)
    if (isReservedName(spec)) {
      throw new HttpError(400, 'Invalid version or dist-tag')
    }
    return { kind: 'version', name, spec }
  }

  if (rest.length === 2 && rest[0] === '-') {
    const filename = decodeSegment(rest[1]!, false)
    const { version } = parseTarballFilename(name, filename)
    return { kind: 'tarball', name, version, filename }
  }

  if (rest.length === 2 && rest[0] === '-rev') {
    decodeSegment(rest[1]!, false)
    return { kind: 'immutable-rev', name }
  }

  if (rest.length === 4 && rest[0] === '-' && rest[2] === '-rev') {
    decodeSegment(rest[1]!, false)
    decodeSegment(rest[3]!, false)
    return { kind: 'immutable-rev', name }
  }

  throw new HttpError(404, 'Not found')
}

// Pure bounded memo of valid parsed routes (errors are never cached).
export function parseNpmRoute(rawPath: string): NpmRoute {
  const cached = routeCache.get(rawPath)
  if (cached !== undefined) return cached
  const route = parseNpmRouteUncached(rawPath)
  if (rawPath.length <= MAX_CACHED_ROUTE_LENGTH) {
    if (routeCache.size >= MAX_ROUTE_CACHE_ENTRIES) {
      const oldest = routeCache.keys().next().value
      if (oldest !== undefined) routeCache.delete(oldest)
    }
    routeCache.set(rawPath, Object.freeze(route))
  }
  return route
}
