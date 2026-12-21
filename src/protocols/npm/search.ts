import { Predicate } from 'effect'
import type { PackageInfo } from '../../contract.ts'
import { snapshotKey } from '../../core/snapshots.ts'
import { encodeUtf8 } from './http.ts'
import {
  frozenIdentity,
  registerCacheClearHook,
  searchSummaryCache,
  type SearchSummaryEntry,
} from './packument-cache.ts'
import { LruCache } from './lru.ts'
import { splitPackageName } from './path.ts'
import { selectPrimaryRelease } from './version-format.ts'

const SEARCH_HEADERS = Object.freeze({
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'private, no-cache',
  vary: 'Authorization',
})

interface SearchQueryCacheEntry {
  // Opaque identities compare the exact visible results without pinning the
  // full package documents or the objects evicted from the summary cache.
  readonly identities: readonly (symbol | undefined)[]
  readonly keyBytes: number
  readonly prefixBytes: Uint8Array<ArrayBuffer>
}

// Bounded query-result cache validated strictly against the exact authorized `packages` list from registry.list().
const searchQueryCache = new LruCache<SearchQueryCacheEntry>(
  64,
  1024 * 1024,
  256 * 1024,
  (e) => e.prefixBytes.byteLength + e.identities.length * 32 + e.keyBytes,
)
registerCacheClearHook(() => searchQueryCache.clear())

let lastIsoMs = -1
let lastIsoSuffix = new Uint8Array(26)

function currentIsoSuffixBytes(): Uint8Array {
  const now = Date.now()
  if (now === lastIsoMs) return lastIsoSuffix
  const iso = new Date(now).toISOString()
  if (iso.length === 24) {
    const buf = new Uint8Array(26)
    for (let i = 0; i < 24; i++) buf[i] = iso.charCodeAt(i)
    buf[24] = 0x22 // '"'
    buf[25] = 0x7d // '}'
    lastIsoMs = now
    lastIsoSuffix = buf
    return buf
  }
  return encodeUtf8(`${iso}"}`)
}

function keywordsMatch(cached: readonly string[], raw: unknown): boolean {
  if (!Array.isArray(raw)) return cached.length === 0
  if (raw.length === cached.length) {
    let exact = true
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] !== cached[i]) {
        exact = false
        break
      }
    }
    if (exact) return true
  }
  let ci = 0
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (!Predicate.isString(item)) continue
    if (ci >= cached.length || cached[ci] !== item) return false
    ci++
  }
  return ci === cached.length
}

function getOrBuildSearchSummary(pkg: PackageInfo, base: string): SearchSummaryEntry | null {
  const snapshot = frozenIdentity(pkg)
  const key = snapshotKey(pkg)
  const cached = searchSummaryCache.peek(key)
  if (snapshot && cached?.snapshot === snapshot && cached.base === base) return cached
  const primary = selectPrimaryRelease(pkg)
  if (!primary) return null

  const rawDesc = primary.metadata.description
  const rawKeywords = primary.metadata.keywords
  const f0 = primary.files[0]
  const sha256 = f0 ? f0.sha256 : ''

  if (
    cached &&
    cached.base === base &&
    cached.version === primary.version &&
    cached.createdAt === primary.createdAt &&
    cached.sha256 === sha256 &&
    cached.publisher === primary.publisher &&
    (rawDesc === cached.description || (rawDesc === undefined && cached.description === '')) &&
    keywordsMatch(cached.keywords, rawKeywords)
  ) {
    if (snapshot) cached.snapshot = snapshot
    return cached
  }

  const description = Predicate.isString(rawDesc) ? rawDesc : ''
  const keywords = Array.isArray(rawKeywords) ? rawKeywords.filter(Predicate.isString) : []
  const { scope } = splitPackageName(pkg.name)
  const object: Record<string, unknown> = {
    package: {
      name: pkg.name,
      scope: scope ?? 'unscoped',
      version: primary.version,
      description,
      keywords,
      date: primary.createdAt,
      links: { npm: `${base}/${pkg.name}` },
      publisher: { username: primary.publisher },
    },
    score: { final: 1, detail: { quality: 1, popularity: 1, maintenance: 1 } },
    searchScore: 1,
  }
  const json = JSON.stringify(object)
  const haystackLower = `${pkg.name} ${description} ${keywords.join(' ')}`.toLowerCase()
  const entry: SearchSummaryEntry = {
    identity: Symbol(),
    snapshot,
    base,
    version: primary.version,
    createdAt: primary.createdAt,
    sha256,
    publisher: primary.publisher,
    description,
    keywords,
    haystackLower,
    json,
    approxBytes: (json.length + haystackLower.length) * 2,
    object,
  }
  searchSummaryCache.set(key, entry)
  return entry
}

function parseSearchParams(rawQuery: string): {
  readonly query: string
  readonly size: number
  readonly from: number
} {
  if (rawQuery.length === 0) return { query: '', size: 20, from: 0 }
  const params = new URLSearchParams(rawQuery)
  const query = (params.get('text') ?? '').trim().toLowerCase()
  const rawSize = Number.parseInt(params.get('size') ?? '20', 10)
  const rawFrom = Number.parseInt(params.get('from') ?? '0', 10)
  const size = Number.isFinite(rawSize) ? Math.min(Math.max(rawSize, 0), 250) : 20
  const from = Number.isFinite(rawFrom) ? Math.max(rawFrom, 0) : 0
  return { query, size, from }
}

function matchesSearchQueryCache(
  entry: SearchQueryCacheEntry,
  packages: readonly PackageInfo[],
  base: string,
): boolean {
  if (entry.identities.length !== packages.length) return false
  for (let i = 0; i < packages.length; i++) {
    const pkg = packages[i]!
    if ((frozenIdentity(pkg) ?? getOrBuildSearchSummary(pkg, base)?.identity) !== entry.identities[i])
      return false
  }
  return true
}

function buildTimestampedResponse(prefixBytes: Uint8Array<ArrayBuffer>): Response {
  const suffix = currentIsoSuffixBytes()
  const plen = prefixBytes.byteLength
  const out = new Uint8Array(new ArrayBuffer(plen + suffix.byteLength))
  out.set(prefixBytes, 0)
  out.set(suffix, plen)
  return new Response(out, { status: 200, headers: SEARCH_HEADERS })
}

export function buildSearchResponse(
  packages: readonly PackageInfo[],
  url: URL,
  base: string,
): Record<string, unknown> {
  const { query, size, from } = parseSearchParams(
    url.search.startsWith('?') ? url.search.slice(1) : url.search,
  )
  const objects: Record<string, unknown>[] = []
  let total = 0
  for (let i = 0; i < packages.length; i++) {
    const summary = getOrBuildSearchSummary(packages[i]!, base)
    if (!summary) continue
    if (query.length > 0 && !summary.haystackLower.includes(query)) continue
    if (total >= from && objects.length < size) {
      summary.object ??= JSON.parse(summary.json) as Record<string, unknown>
      objects.push(summary.object)
    }
    total++
  }
  return { objects, total, time: new Date().toISOString() }
}

export function respondSearch(request: Request, packages: readonly PackageInfo[], base: string): Response {
  if (request.method === 'HEAD' || request.method === 'head') {
    return new Response(null, { status: 200, headers: SEARCH_HEADERS })
  }

  const qIdx = request.url.indexOf('?')
  const rawQuery = qIdx >= 0 ? request.url.slice(qIdx + 1) : ''
  const { query, size, from } = parseSearchParams(rawQuery)
  // Only normalized public search arguments belong in a cache key.
  const cacheKey = query.length <= 2048 ? JSON.stringify([base, query, size, from]) : null
  const cached = cacheKey && searchQueryCache.get(cacheKey)
  if (cached && matchesSearchQueryCache(cached, packages, base)) {
    return buildTimestampedResponse(cached.prefixBytes)
  }

  const selectedJson: string[] = []
  const identities: (symbol | undefined)[] = []
  let total = 0

  for (const pkg of packages) {
    const summary = getOrBuildSearchSummary(pkg, base)
    identities.push(frozenIdentity(pkg) ?? summary?.identity)
    if (!summary) continue

    if (query.length > 0 && !summary.haystackLower.includes(query)) continue
    if (total >= from && selectedJson.length < size) {
      selectedJson.push(summary.json)
    }
    total++
  }

  const prefixBytes = encodeUtf8(`{"objects":[${selectedJson.join(',')}],"total":${total},"time":"`)
  if (cacheKey)
    searchQueryCache.set(cacheKey, {
      identities,
      keyBytes: cacheKey.length * 2,
      prefixBytes,
    })
  return buildTimestampedResponse(prefixBytes)
}
