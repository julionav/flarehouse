import type { PackageInfo, Release } from '../../contract.ts'
import { EtagHasher } from './http.ts'
import { snapshotRevision } from '../../core/snapshots.ts'
import { explicitDeprecated } from './version-format.ts'
import { LruCache } from './lru.ts'

export interface ResponseView {
  snapshot?: symbol
  readonly base: string
  readonly etag: string
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly headers200: Readonly<Record<string, string>>
  readonly headers304: Readonly<Record<string, string>>
}

export interface PrimarySnapshot {
  readonly version: string
  readonly createdAt: string
  readonly sha256: string
  readonly readme: unknown
  readonly description: unknown
}

export interface PackumentCacheEntry {
  readonly revision: string
  readonly view: ResponseView
  readonly updatedAt: string
  readonly tagNames: readonly string[]
  readonly tagVersions: readonly string[]
  readonly releaseVersions: readonly string[]
  readonly releaseCreatedAts: readonly string[]
  readonly releaseShas: readonly string[]
  readonly releaseFilenames: readonly string[]
  readonly releaseYanked: Uint8Array
  readonly releaseDeprecateds: readonly (string | undefined)[]
  readonly releaseHashes: Uint32Array
  readonly incremental: boolean
  readonly versionsStart: number
  readonly versionsEnd: number
  readonly timeStart: number
  readonly timeEnd: number
  readonly tailStart: number
  readonly primary: PrimarySnapshot | null
  readonly versionStarts: Uint32Array
  readonly versionEnds: Uint32Array
  readonly timeStarts: Uint32Array | null
  readonly timeEnds: Uint32Array | null
}

export interface ReleaseDiffPlan {
  readonly releaseHashes: Uint32Array
  readonly matchedPrefixLen: number
  readonly identicalReleases: boolean
  readonly slotMatched: Uint8Array | null
}

export interface SingleVersionCacheEntry {
  readonly revision: string
  readonly view: ResponseView
  readonly createdAt: string
  readonly yanked: boolean
  readonly sha256: string
  readonly filename: string
  readonly publisher: string
  readonly deprecated: string | undefined
}

export interface SearchSummaryEntry {
  snapshot?: symbol
  readonly identity: symbol
  readonly base: string
  readonly version: string
  readonly createdAt: string
  readonly sha256: string
  readonly publisher: string
  readonly description: string
  readonly keywords: readonly string[]
  readonly haystackLower: string
  readonly json: string
  readonly approxBytes: number
  object?: Record<string, unknown>
}

// A snapshot can recognize the corresponding serialized view without owning it.
// Once evicted, a body is collectible even while the package is still hot.
const identities = new WeakMap<PackageInfo, symbol>()
export function frozenIdentity(pkg: PackageInfo) {
  if (!Object.isFrozen(pkg)) return undefined
  const existing = identities.get(pkg)
  if (existing) return existing
  // Core snapshots freeze descendants first. Never trust a shallow wrapper.
  if (!Object.isFrozen(pkg.tags) || !Object.isFrozen(pkg.releases)) return undefined
  const id = Symbol()
  identities.set(pkg, id)
  return id
}

function packumentWeight(e: PackumentCacheEntry) {
  // Include estimated release indexes, tags and any strings retained for tail reuse.
  let size = e.view.bytes.byteLength + e.releaseVersions.length * 256 + e.tagNames.length * 64
  if (e.primary) {
    for (const value of [e.primary.readme, e.primary.description]) {
      if (value === undefined) continue
      if (typeof value !== 'string') return Infinity
      size += value.length * 2
    }
  }
  return size
}
export const tagCache = new LruCache<ResponseView>(256, 256 * 1024, 32 * 1024, (e) => e.bytes.byteLength)
export const corgiCache = new LruCache<PackumentCacheEntry>(
  384,
  8 * 1024 * 1024,
  4 * 1024 * 1024,
  packumentWeight,
)
export const fullCache = new LruCache<PackumentCacheEntry>(
  256,
  8 * 1024 * 1024,
  4 * 1024 * 1024,
  packumentWeight,
)
export const singleVersionCache = new LruCache<SingleVersionCacheEntry>(
  256,
  4 * 1024 * 1024,
  1 * 1024 * 1024,
  (e) => e.view.bytes.byteLength,
)
export const searchSummaryCache = new LruCache<SearchSummaryEntry>(
  1024,
  2 * 1024 * 1024,
  64 * 1024,
  (e) => e.approxBytes,
)

const clearHooks: Array<() => void> = []
export function registerCacheClearHook(fn: () => void): void {
  clearHooks.push(fn)
}

export function clearNpmReadCaches(): void {
  tagCache.clear()
  corgiCache.clear()
  fullCache.clear()
  singleVersionCache.clear()
  searchSummaryCache.clear()
  for (let i = 0; i < clearHooks.length; i++) clearHooks[i]!()
}

export function makeResponseView(
  base: string,
  etag: string,
  bytes: Uint8Array<ArrayBuffer>,
  contentType: string,
  vary: string,
): ResponseView {
  const headers304 = Object.freeze({
    'content-type': contentType,
    etag,
    vary,
    'cache-control': 'private, no-cache',
  })
  const headers200 = Object.freeze({
    'content-type': contentType,
    etag,
    vary,
    'cache-control': 'private, no-cache',
    'content-length': String(bytes.byteLength),
  })
  return { base, etag, bytes, headers200, headers304 }
}

function hashStringPair(str: string, h1: number, h2: number): [number, number] {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193)
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b)
  }
  return [h1, h2]
}

export function writeReleaseHash(release: Release, out: Uint32Array, index: number): void {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  ;[h1, h2] = hashStringPair(release.version, h1, h2)
  h1 = Math.imul(h1 ^ (release.yanked ? 0x21 : 0x3a), 0x01000193)
  ;[h1, h2] = hashStringPair(release.publisher, h1, h2)
  const f0 = release.files[0]
  if (f0) {
    ;[h1, h2] = hashStringPair(f0.sha256, h1, h2)
    ;[h1, h2] = hashStringPair(f0.name, h1, h2)
  }
  ;[h1, h2] = hashStringPair(release.createdAt, h1, h2)
  ;[h1, h2] = hashStringPair(JSON.stringify(release.metadata), h1, h2)
  out[index * 2] = h1 >>> 0
  out[index * 2 + 1] = h2 >>> 0
}

export function extractTagSnapshot(tags: Record<string, string>): {
  readonly names: string[]
  readonly versions: string[]
} {
  const names: string[] = []
  for (const key in tags) {
    if (Object.hasOwn(tags, key)) names.push(key)
  }
  if (names.length > 1) names.sort()
  const versions: string[] = []
  for (let i = 0; i < names.length; i++) versions.push(tags[names[i]!]!)
  return { names, versions }
}

function tagsMatchSnapshot(
  tagNames: readonly string[],
  tagVersions: readonly string[],
  tags: Record<string, string>,
): boolean {
  let count = 0
  for (const key in tags) {
    if (Object.hasOwn(tags, key)) count++
  }
  if (count !== tagNames.length) return false
  for (let i = 0; i < tagNames.length; i++) {
    if (tags[tagNames[i]!] !== tagVersions[i]) return false
  }
  return true
}

const TEMP_HASH = new Uint32Array(2)

export function releaseMatchesSlot(entry: PackumentCacheEntry, i: number, r: Release): boolean {
  if (entry.releaseVersions[i] !== r.version || entry.releaseYanked[i] !== (r.yanked ? 1 : 0)) return false
  if (entry.releaseCreatedAts[i] !== r.createdAt) return false
  const f0 = r.files[0]
  if (entry.releaseShas[i] !== (f0 ? f0.sha256 : '') || entry.releaseFilenames[i] !== (f0 ? f0.name : '')) {
    return false
  }
  const rawDep = r.metadata.deprecated
  if (rawDep !== entry.releaseDeprecateds[i] && explicitDeprecated(r) !== entry.releaseDeprecateds[i]) {
    return false
  }
  writeReleaseHash(r, TEMP_HASH, 0)
  return entry.releaseHashes[i * 2] === TEMP_HASH[0] && entry.releaseHashes[i * 2 + 1] === TEMP_HASH[1]
}

export function matchesPackumentState(entry: PackumentCacheEntry, pkg: PackageInfo, base: string): boolean {
  if (
    entry.view.base !== base ||
    entry.updatedAt !== pkg.updatedAt ||
    entry.revision !== snapshotRevision(pkg)
  )
    return false
  const releases = pkg.releases
  const len = releases.length
  const rVersions = entry.releaseVersions
  if (rVersions.length !== len || !tagsMatchSnapshot(entry.tagNames, entry.tagVersions, pkg.tags))
    return false
  const rCreated = entry.releaseCreatedAts
  const rShas = entry.releaseShas
  const rFiles = entry.releaseFilenames
  const rYanked = entry.releaseYanked
  const rDeps = entry.releaseDeprecateds
  for (let i = 0; i < len; i++) {
    const r = releases[i]!
    if (rVersions[i] !== r.version || rYanked[i] !== (r.yanked ? 1 : 0) || rCreated[i] !== r.createdAt)
      return false
    const f0 = r.files[0]
    if (rShas[i] !== (f0 ? f0.sha256 : '') || rFiles[i] !== (f0 ? f0.name : '')) return false
    const rawDep = r.metadata.deprecated
    if (rawDep !== rDeps[i] && explicitDeprecated(r) !== rDeps[i]) return false
  }
  return true
}

// Single-pass release diff + incremental 64-bit per-release hash reuse shared by ETag and assembly.
export function planReleaseDiff(
  releases: readonly Release[],
  prev: PackumentCacheEntry | undefined,
  base: string,
): ReleaseDiffPlan {
  const n = releases.length
  const reusable = prev !== undefined && prev.view.base === base ? prev : undefined
  if (!reusable) {
    const releaseHashes = new Uint32Array(n * 2)
    for (let i = 0; i < n; i++) writeReleaseHash(releases[i]!, releaseHashes, i)
    return { releaseHashes, matchedPrefixLen: 0, identicalReleases: false, slotMatched: null }
  }
  const prevLen = reusable.releaseVersions.length
  const limit = Math.min(n, prevLen)
  let matchedPrefixLen = 0
  while (
    matchedPrefixLen < limit &&
    releaseMatchesSlot(reusable, matchedPrefixLen, releases[matchedPrefixLen]!)
  ) {
    matchedPrefixLen++
  }
  if (matchedPrefixLen === n && n === prevLen) {
    return {
      releaseHashes: reusable.releaseHashes,
      matchedPrefixLen: n,
      identicalReleases: true,
      slotMatched: null,
    }
  }
  const releaseHashes = new Uint32Array(n * 2)
  if (matchedPrefixLen > 0) releaseHashes.set(reusable.releaseHashes.subarray(0, matchedPrefixLen * 2), 0)
  if (matchedPrefixLen === limit) {
    for (let i = matchedPrefixLen; i < n; i++) writeReleaseHash(releases[i]!, releaseHashes, i)
    return { releaseHashes, matchedPrefixLen, identicalReleases: false, slotMatched: null }
  }
  const slotMatched = new Uint8Array(n)
  slotMatched.fill(1, 0, matchedPrefixLen)
  const prevHashes = reusable.releaseHashes
  for (let i = matchedPrefixLen; i < n; i++) {
    const r = releases[i]!
    if (i < prevLen && releaseMatchesSlot(reusable, i, r)) {
      slotMatched[i] = 1
      releaseHashes[i * 2] = prevHashes[i * 2]!
      releaseHashes[i * 2 + 1] = prevHashes[i * 2 + 1]!
    } else {
      writeReleaseHash(r, releaseHashes, i)
    }
  }
  return { releaseHashes, matchedPrefixLen, identicalReleases: false, slotMatched }
}

export function finalizePackumentEtag(
  pkg: PackageInfo,
  base: string,
  abbreviated: boolean,
  tagNames: readonly string[],
  tagVersions: readonly string[],
  releaseHashes: Uint32Array,
): string {
  const hasher = new EtagHasher()
  hasher.update(snapshotRevision(pkg)).updateChar(0x7c)
  hasher.updateChar(abbreviated ? 0x63 : 0x66).updateChar(0x7c)
  hasher
    .update(base)
    .updateChar(0x7c)
    .update(pkg.name)
    .updateChar(0x7c)
    .update(pkg.updatedAt)
    .updateChar(0x7c)
  for (let i = 0; i < tagNames.length; i++) {
    hasher.update(tagNames[i]!).updateChar(0x3d).update(tagVersions[i]!).updateChar(0x3b)
  }
  hasher.updateChar(0x7c)
  for (let i = 0; i < releaseHashes.length; i++) hasher.updateUint32(releaseHashes[i]!)
  return `"${hasher.digestHex()}"`
}

export function computeSingleVersionEtag(
  pkgName: string,
  base: string,
  release: Release,
  revision: string,
): string {
  const hasher = new EtagHasher()
  hasher
    .update('v|')
    .update(revision)
    .updateChar(0x7c)
    .update(base)
    .updateChar(0x7c)
    .update(pkgName)
    .updateChar(0x7c)
  hasher.update(release.version).updateChar(0x7c).update(release.createdAt).updateChar(0x7c)
  hasher.updateChar(release.yanked ? 0x31 : 0x30).updateChar(0x7c)
  const f0 = release.files[0]
  if (f0) hasher.update(f0.sha256).updateChar(0x7c).update(f0.name)
  const dep = explicitDeprecated(release)
  if (dep !== undefined) hasher.updateChar(0x7c).update(dep)
  return `"${hasher.digestHex()}"`
}

export function computeDistTagsEtag(pkg: PackageInfo): string {
  const hasher = new EtagHasher()
  hasher.update('t|').update(pkg.name).updateChar(0x7c)
  const { names, versions } = extractTagSnapshot(pkg.tags)
  for (let i = 0; i < names.length; i++) {
    hasher.update(names[i]!).updateChar(0x3d).update(versions[i]!).updateChar(0x3b)
  }
  return `"${hasher.digestHex()}"`
}

export function matchesSingleVersionEntry(
  entry: SingleVersionCacheEntry,
  release: Release,
  base: string,
): boolean {
  if (entry.view.base !== base || entry.createdAt !== release.createdAt) return false
  if (entry.yanked !== Boolean(release.yanked) || entry.publisher !== release.publisher) return false
  const f0 = release.files[0]
  if (entry.sha256 !== (f0 ? f0.sha256 : '') || entry.filename !== (f0 ? f0.name : '')) return false
  const rawDep = release.metadata.deprecated
  return rawDep === entry.deprecated || explicitDeprecated(release) === entry.deprecated
}
