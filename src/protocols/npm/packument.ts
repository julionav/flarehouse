import type { PackageInfo, Release } from '../../contract.ts'
import { HttpError } from '../../contract.ts'
import { snapshotKey, snapshotRevision } from '../../core/snapshots.ts'
import { encodeUtf8, matchesIfNoneMatch } from './http.ts'
import { assemblePackumentEntry } from './packument-assemble.ts'
import {
  clearNpmReadCaches,
  computeDistTagsEtag,
  computeSingleVersionEtag,
  corgiCache,
  frozenIdentity,
  extractTagSnapshot,
  finalizePackumentEtag,
  fullCache,
  tagCache,
  makeResponseView,
  matchesPackumentState,
  matchesSingleVersionEntry,
  planReleaseDiff,
  singleVersionCache,
  type ResponseView,
} from './packument-cache.ts'
import { buildSearchResponse, respondSearch } from './search.ts'
import {
  buildAbbreviatedVersion,
  buildFullVersion,
  buildPackument,
  cleanDistTags,
  explicitDeprecated,
} from './version-format.ts'

export {
  buildAbbreviatedVersion,
  buildFullVersion,
  buildPackument,
  buildSearchResponse,
  clearNpmReadCaches,
  respondSearch,
}

export const INSTALL_V1_MEDIA_TYPE = 'application/vnd.npm.install-v1+json'
export const JSON_MEDIA_TYPE = 'application/json'

const INSTALL_V1_CONTENT_TYPE = `${INSTALL_V1_MEDIA_TYPE}; charset=utf-8`
const JSON_CONTENT_TYPE = `${JSON_MEDIA_TYPE}; charset=utf-8`

export function prefersInstallV1(acceptHeader: string | null): boolean {
  if (!acceptHeader) return false
  if (
    acceptHeader === INSTALL_V1_MEDIA_TYPE ||
    acceptHeader === 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*'
  ) {
    return true
  }
  if (acceptHeader === JSON_MEDIA_TYPE || acceptHeader === '*/*') {
    return false
  }
  let corgiQ = 0
  let jsonQ = -1

  for (const part of acceptHeader.split(',')) {
    const segments = part.trim().split(';')
    const mediaType = segments[0]?.trim().toLowerCase()
    if (!mediaType) continue

    let q = 1
    let validQ = true
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i]!.trim()
      const eq = param.indexOf('=')
      if (eq <= 0) continue
      const key = param.slice(0, eq).trim().toLowerCase()
      if (key === 'q') {
        const parsed = Number(param.slice(eq + 1).trim())
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          validQ = false
        } else {
          q = parsed
        }
        break
      }
    }
    if (!validQ) continue

    if (mediaType === INSTALL_V1_MEDIA_TYPE && q > corgiQ) {
      corgiQ = q
    } else if (mediaType === JSON_MEDIA_TYPE && q > jsonQ) {
      jsonQ = q
    }
  }

  return corgiQ > 0 && corgiQ >= jsonQ
}

function respondFromView(request: Request, view: ResponseView): Response {
  if (matchesIfNoneMatch(request.headers.get('if-none-match'), view.etag)) {
    return new Response(null, { status: 304, headers: view.headers304 })
  }
  if (request.method === 'HEAD' || request.method === 'head') {
    return new Response(null, { status: 200, headers: view.headers200 })
  }
  return new Response(view.bytes, { status: 200, headers: view.headers200 })
}

export async function respondPackument(request: Request, pkg: PackageInfo, base: string): Promise<Response> {
  const abbreviated = prefersInstallV1(request.headers.get('accept'))

  const snapshot = frozenIdentity(pkg)
  const cache = abbreviated ? corgiCache : fullCache
  const key = snapshotKey(pkg)
  const prior = cache.get(key)
  if (snapshot && prior?.view.snapshot === snapshot && prior.view.base === base)
    return respondFromView(request, prior.view)
  // Restores can replace a history at an identical timestamp. Never splice
  // bytes from a different revision into that replacement.
  const existing =
    prior && prior.updatedAt === pkg.updatedAt && prior.revision !== snapshotRevision(pkg) ? undefined : prior
  if (existing !== undefined && matchesPackumentState(existing, pkg, base)) {
    if (snapshot) existing.view.snapshot = snapshot
    return respondFromView(request, existing.view)
  }

  const contentType = abbreviated ? INSTALL_V1_CONTENT_TYPE : JSON_CONTENT_TYPE
  const { names: tagNames, versions: tagVersions } = extractTagSnapshot(pkg.tags)
  const diff = planReleaseDiff(pkg.releases, existing, base)
  const etag = finalizePackumentEtag(pkg, base, abbreviated, tagNames, tagVersions, diff.releaseHashes)

  const headers304 = {
    'content-type': contentType,
    etag,
    vary: 'Accept, Authorization',
    'cache-control': 'private, no-cache',
  }
  if (matchesIfNoneMatch(request.headers.get('if-none-match'), etag)) {
    return new Response(null, { status: 304, headers: headers304 })
  }
  if (request.method === 'HEAD' || request.method === 'head') {
    return new Response(null, { status: 200, headers: headers304 })
  }

  const built = assemblePackumentEntry(
    pkg,
    base,
    abbreviated,
    contentType,
    etag,
    tagNames,
    tagVersions,
    diff,
    existing,
  )
  if (snapshot) built.view.snapshot = snapshot
  cache.set(key, built)
  return new Response(built.view.bytes, { status: 200, headers: built.view.headers200 })
}

export async function respondSingleVersion(
  request: Request,
  pkg: PackageInfo,
  spec: string,
  base: string,
): Promise<Response> {
  const targetVersion = Object.hasOwn(pkg.tags, spec) ? pkg.tags[spec]! : spec
  const snapshot = frozenIdentity(pkg)
  const cacheKey = `${snapshotKey(pkg)}@${targetVersion}`
  const existing = singleVersionCache.get(cacheKey)
  if (snapshot && existing?.view.snapshot === snapshot && existing.view.base === base)
    return respondFromView(request, existing.view)
  const releases = pkg.releases
  let release: Release | undefined
  for (let i = releases.length - 1; i >= 0; i--) {
    if (releases[i]!.version === targetVersion) {
      release = releases[i]
      break
    }
  }
  if (!release) {
    throw new HttpError(404, 'Version not found')
  }

  if (
    existing !== undefined &&
    existing.revision === snapshotRevision(pkg) &&
    matchesSingleVersionEntry(existing, release, base)
  ) {
    if (snapshot) existing.view.snapshot = snapshot
    return respondFromView(request, existing.view)
  }

  const etag = computeSingleVersionEtag(pkg.name, base, release, snapshotRevision(pkg))
  const headers304 = {
    'content-type': JSON_CONTENT_TYPE,
    etag,
    vary: 'Authorization',
    'cache-control': 'private, no-cache',
  }
  if (matchesIfNoneMatch(request.headers.get('if-none-match'), etag)) {
    return new Response(null, { status: 304, headers: headers304 })
  }
  if (request.method === 'HEAD' || request.method === 'head') {
    return new Response(null, { status: 200, headers: headers304 })
  }

  const bytes = encodeUtf8(JSON.stringify(buildFullVersion(base, pkg.name, release, true)))
  const view = makeResponseView(base, etag, bytes, JSON_CONTENT_TYPE, 'Authorization')
  const f0 = release.files[0]
  singleVersionCache.set(cacheKey, {
    view,
    revision: snapshotRevision(pkg),
    createdAt: release.createdAt,
    yanked: Boolean(release.yanked),
    sha256: f0 ? f0.sha256 : '',
    filename: f0 ? f0.name : '',
    publisher: release.publisher,
    deprecated: explicitDeprecated(release),
  })
  if (snapshot) view.snapshot = snapshot
  return new Response(view.bytes, { status: 200, headers: view.headers200 })
}

export function respondDistTags(request: Request, pkg: PackageInfo): Response {
  const snapshot = frozenIdentity(pkg)
  const key = snapshotKey(pkg)
  const cached = snapshot && tagCache.get(key)
  if (cached && cached.snapshot === snapshot) return respondFromView(request, cached)
  const etag = computeDistTagsEtag(pkg)
  const headers304 = {
    'content-type': JSON_CONTENT_TYPE,
    etag,
    'cache-control': 'private, no-cache',
    vary: 'Authorization',
  }
  if (matchesIfNoneMatch(request.headers.get('if-none-match'), etag)) {
    return new Response(null, { status: 304, headers: headers304 })
  }
  if (request.method === 'HEAD' || request.method === 'head') {
    return new Response(null, { status: 200, headers: headers304 })
  }

  const bytes = encodeUtf8(JSON.stringify(cleanDistTags(pkg.tags)))
  const view = makeResponseView('', etag, bytes, JSON_CONTENT_TYPE, 'Authorization')
  if (snapshot) {
    view.snapshot = snapshot
    tagCache.set(key, view)
  }
  return new Response(view.bytes, { status: 200, headers: view.headers200 })
}
