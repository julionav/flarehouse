import { Predicate, Schema } from 'effect'
import semver from 'semver'
import { HttpError, type PackageInfo, type Release } from '../../contract'
import { segment } from '../../core/http'

const CRATE_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/
const SEMVER_STRICT_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/
export const MAX_PUBLISH_JSON_BYTES = 1024 * 1024
const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

export const PublishDepSchema = Schema.Struct({
  name: Schema.String,
  version_req: Schema.String,
  features: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  optional: Schema.optional(Schema.NullOr(Schema.Boolean)),
  default_features: Schema.optional(Schema.NullOr(Schema.Boolean)),
  target: Schema.optional(Schema.NullOr(Schema.String)),
  kind: Schema.optional(Schema.NullOr(Schema.Literals(['normal', 'dev', 'build']))),
  registry: Schema.optional(Schema.NullOr(Schema.String)),
  explicit_name_in_toml: Schema.optional(Schema.NullOr(Schema.String)),
})

export const PublishPayloadSchema = Schema.Struct({
  name: Schema.String,
  vers: Schema.String,
  deps: Schema.optional(Schema.NullOr(Schema.Array(PublishDepSchema))),
  features: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Array(Schema.String)))),
  links: Schema.optional(Schema.NullOr(Schema.String)),
  rust_version: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  license: Schema.optional(Schema.NullOr(Schema.String)),
  repository: Schema.optional(Schema.NullOr(Schema.String)),
  documentation: Schema.optional(Schema.NullOr(Schema.String)),
  homepage: Schema.optional(Schema.NullOr(Schema.String)),
  keywords: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  categories: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
})

export type PublishPayload = typeof PublishPayloadSchema.Type

export interface CargoIndexDep {
  name: string
  req: string
  features: readonly string[]
  optional: boolean
  default_features: boolean
  target: string | null
  kind: 'normal' | 'dev' | 'build'
  registry?: string | null
  package?: string | null
}

const decodePublishPayload = Schema.decodeUnknownOption(PublishPayloadSchema)

export function isReservedName(value: string): boolean {
  return RESERVED_KEYS.has(value) || Object.hasOwn(Object.prototype, value)
}

export function validateCrateName(raw: string): { original: string; canonical: string } {
  if (!CRATE_NAME_RE.test(raw)) {
    throw new HttpError(400, 'Invalid crate name')
  }
  const canonical = raw.toLowerCase()
  if (isReservedName(canonical) || isReservedName(raw)) {
    throw new HttpError(400, 'Invalid crate name')
  }
  segment(canonical, 'crate')
  return { original: raw, canonical }
}

export function validateCrateVersion(raw: string): string {
  if (!SEMVER_STRICT_RE.test(raw) || !semver.parse(raw)) {
    throw new HttpError(400, 'Invalid crate version')
  }
  if (isReservedName(raw)) {
    throw new HttpError(400, 'Invalid crate version')
  }
  segment(raw, 'version')
  return raw
}

export function crateFilename(canonicalName: string, version: string): string {
  const filename = `${canonicalName}-${version}.crate`
  return segment(filename, 'filename')
}

export function sparsePrefix(canonicalName: string): string[] {
  const len = canonicalName.length
  if (len === 1) return ['1']
  if (len === 2) return ['2']
  if (len === 3) return ['3', canonicalName.slice(0, 1)]
  return [canonicalName.slice(0, 2), canonicalName.slice(2, 4)]
}

export function matchSparsePath(segments: string[]): string | null {
  if (segments.length < 2 || segments.length > 3) return null
  const rawName = segments[segments.length - 1]
  if (!CRATE_NAME_RE.test(rawName)) return null
  const canonical = rawName.toLowerCase()
  if (isReservedName(canonical) || rawName !== canonical) return null
  const expected = sparsePrefix(canonical)
  const actual = segments.slice(0, -1)
  if (actual.length !== expected.length) return null
  for (let i = 0; i < expected.length; i++) {
    if (actual[i] !== expected[i]) return null
  }
  return canonical
}

export function decodeSegment(raw: string, label: string): string {
  if (raw.includes('%2f') || raw.includes('%2F') || raw.includes('%5c') || raw.includes('%5C')) {
    throw new HttpError(400, `Invalid ${label}`)
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    throw new HttpError(400, `Invalid ${label}`)
  }
  if (decoded.includes('/') || decoded.includes('\\') || decoded.length === 0) {
    throw new HttpError(400, `Invalid ${label}`)
  }
  return decoded
}

function sanitizeFeatures(
  input?: Readonly<Record<string, readonly string[]>> | null,
): Record<string, string[]> {
  const result: Record<string, string[]> = Object.create(null) as Record<string, string[]>
  if (!input) return result
  for (const [key, values] of Object.entries(input)) {
    if (isReservedName(key)) {
      throw new HttpError(400, 'Invalid feature name')
    }
    result[key] = [...values]
  }
  return result
}

function hasV2FeatureSyntax(features: Readonly<Record<string, readonly string[]>>): boolean {
  for (const values of Object.values(features)) {
    for (const val of values) {
      if (val.startsWith('dep:') || val.includes('?/')) return true
    }
  }
  return false
}

export interface ParsedPublish {
  canonicalName: string
  originalName: string
  version: string
  filename: string
  metadata: Record<string, unknown>
}

export function parsePublishMetadata(jsonBytes: Uint8Array): ParsedPublish {
  let rawJson: unknown
  try {
    rawJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(jsonBytes))
  } catch {
    throw new HttpError(400, 'Invalid publish metadata JSON')
  }

  const parsed = decodePublishPayload(rawJson)
  if (parsed._tag === 'None') {
    throw new HttpError(400, 'Invalid publish metadata schema')
  }
  const payload = parsed.value

  const { original: originalName, canonical: canonicalName } = validateCrateName(payload.name)
  const version = validateCrateVersion(payload.vers)
  const filename = crateFilename(canonicalName, version)

  const deps: CargoIndexDep[] = (payload.deps ?? []).map((dep) => {
    const renamed = Predicate.isString(dep.explicit_name_in_toml) && dep.explicit_name_in_toml.length > 0
    const entry: CargoIndexDep = {
      name: renamed ? (dep.explicit_name_in_toml as string) : dep.name,
      req: dep.version_req,
      features: [...(dep.features ?? [])],
      optional: dep.optional ?? false,
      default_features: dep.default_features ?? true,
      target: dep.target ?? null,
      kind: dep.kind ?? 'normal',
    }
    if (Predicate.isString(dep.registry)) {
      entry.registry = dep.registry
    }
    if (renamed) {
      entry.package = dep.name
    }
    return entry
  })

  const features = sanitizeFeatures(payload.features)
  const v2 = hasV2FeatureSyntax(features)
  const metadata: Record<string, unknown> = {
    name: originalName,
    deps,
    features,
    links: payload.links ?? null,
    ...(v2 ? { v: 2 } : {}),
  }
  if (Predicate.isString(payload.rust_version) && payload.rust_version.length > 0) {
    metadata.rust_version = payload.rust_version
  }
  if (Predicate.isString(payload.description)) metadata.description = payload.description
  if (Predicate.isString(payload.license)) metadata.license = payload.license
  if (Predicate.isString(payload.repository)) metadata.repository = payload.repository
  if (Predicate.isString(payload.documentation)) metadata.documentation = payload.documentation
  if (Predicate.isString(payload.homepage)) metadata.homepage = payload.homepage
  if (payload.keywords) metadata.keywords = [...payload.keywords]
  if (payload.categories) metadata.categories = [...payload.categories]

  return { canonicalName, originalName, version, filename, metadata }
}

export function formatIndexLine(pkgName: string, release: Release): string {
  const filename = crateFilename(pkgName, release.version)
  const crateFile =
    release.files.find((f) => f.name === filename) ?? release.files.find((f) => f.name.endsWith('.crate'))
  const meta = release.metadata
  const features = Predicate.isObject(meta.features)
    ? (meta.features as Record<string, readonly string[]>)
    : {}
  const entry: Record<string, unknown> = {
    name: Predicate.isString(meta.name) ? meta.name : pkgName,
    vers: release.version,
    deps: Array.isArray(meta.deps) ? meta.deps : [],
    cksum: crateFile?.sha256 ?? '',
    features,
    yanked: Boolean(release.yanked),
    links: Predicate.isString(meta.links) ? meta.links : null,
  }
  if (meta.v === 2 || hasV2FeatureSyntax(features)) {
    entry.v = 2
  }
  if (Predicate.isString(meta.rust_version) && meta.rust_version.length > 0) {
    entry.rust_version = meta.rust_version
  }
  return JSON.stringify(entry)
}

export function renderIndex(pkg: PackageInfo): string {
  return `${pkg.releases.map((r) => formatIndexLine(pkg.name, r)).join('\n')}\n`
}

function compareVersionsSafe(a: Release, b: Release): number {
  const pa = semver.parse(a.version)
  const pb = semver.parse(b.version)
  if (pa && pb) {
    const cmp = semver.compare(pa, pb)
    if (cmp !== 0) return cmp
  }
  return a.createdAt.localeCompare(b.createdAt)
}

export function latestRelease(pkg: PackageInfo): Release | undefined {
  let bestNonYanked: Release | undefined
  let bestAny: Release | undefined
  for (const r of pkg.releases) {
    if (!bestAny || compareVersionsSafe(r, bestAny) > 0) bestAny = r
    if (!r.yanked && (!bestNonYanked || compareVersionsSafe(r, bestNonYanked) > 0)) {
      bestNonYanked = r
    }
  }
  return bestNonYanked ?? bestAny
}

export function releaseDescription(release: Release | undefined): string | null {
  if (!release) return null
  return Predicate.isString(release.metadata.description) ? release.metadata.description : null
}

export function normalizeSearchTerm(input: string): string {
  return input.trim().toLowerCase().replaceAll('_', '-')
}

export function cargoErrorResponse(error: HttpError): Response {
  return Response.json(
    { errors: [{ detail: error.message }] },
    { status: error.status, headers: error.headers },
  )
}
