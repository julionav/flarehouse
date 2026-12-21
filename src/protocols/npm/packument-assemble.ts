import type { PackageInfo, Release } from '../../contract.ts'
import { encodeUtf8, isReservedName } from './http.ts'
import {
  makeResponseView,
  type PackumentCacheEntry,
  type PrimarySnapshot,
  type ReleaseDiffPlan,
} from './packument-cache.ts'
import { snapshotRevision } from '../../core/snapshots.ts'
import { type SegmentSink, appendTimeSection, appendVersionsSection } from './packument-sections.ts'
import {
  buildPackument,
  cleanDistTags,
  explicitDeprecated,
  selectPrimaryRelease,
  TOP_LEVEL_LIFT_FIELDS,
} from './version-format.ts'

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/
const EMPTY_UINT32 = new Uint32Array(0)
const CLOSE_ABBREV_BYTES = new Uint8Array([0x7d, 0x7d])

function isSimpleVersionKey(v: string, abbreviated: boolean): boolean {
  if (isReservedName(v) || ARRAY_INDEX_RE.test(v)) return false
  return abbreviated || (v !== 'created' && v !== 'modified')
}

function checkUniqueAndEligible(
  releases: readonly Release[],
  abbreviated: boolean,
  matchedPrefixLen: number,
  prevVersions: readonly string[] | undefined,
  slotMatched: Uint8Array | null,
): boolean {
  const n = releases.length
  if (matchedPrefixLen === n) return true
  if (prevVersions && matchedPrefixLen === n - 1) {
    const newVer = releases[n - 1]!.version
    if (!isSimpleVersionKey(newVer, abbreviated)) return false
    for (let i = 0; i < matchedPrefixLen; i++) if (prevVersions[i] === newVer) return false
    return true
  }
  if (prevVersions && slotMatched && n === prevVersions.length) {
    let sameVersions = true
    for (let i = matchedPrefixLen; i < n; i++) {
      if (releases[i]!.version !== prevVersions[i]) {
        sameVersions = false
        break
      }
    }
    if (sameVersions) return true
  }
  const seen = new Set<string>()
  for (let i = 0; i < n; i++) {
    const v = releases[i]!.version
    if (!isSimpleVersionKey(v, abbreviated) || seen.has(v)) return false
    seen.add(v)
  }
  return true
}

function buildReleaseSnapshot(
  releases: readonly Release[],
  prev: PackumentCacheEntry | undefined,
  matchedPrefixLen: number,
  slotMatched: Uint8Array | null,
) {
  const n = releases.length
  const copyAll = prev !== undefined && slotMatched !== null && n === prev.releaseVersions.length
  const copyLen = copyAll ? n : prev ? matchedPrefixLen : 0
  const releaseVersions = copyLen > 0 ? prev!.releaseVersions.slice(0, copyLen) : []
  const releaseCreatedAts = copyLen > 0 ? prev!.releaseCreatedAts.slice(0, copyLen) : []
  const releaseShas = copyLen > 0 ? prev!.releaseShas.slice(0, copyLen) : []
  const releaseFilenames = copyLen > 0 ? prev!.releaseFilenames.slice(0, copyLen) : []
  const releaseYanked = new Uint8Array(n)
  const releaseDeprecateds: (string | undefined)[] =
    copyLen > 0 ? prev!.releaseDeprecateds.slice(0, copyLen) : []
  if (copyLen > 0) releaseYanked.set(prev!.releaseYanked.subarray(0, copyLen), 0)

  for (let i = matchedPrefixLen; i < n; i++) {
    if (copyAll && slotMatched![i] === 1) continue
    const r = releases[i]!
    const f0 = r.files[0]
    const sha = f0 ? f0.sha256 : ''
    const fname = f0 ? f0.name : ''
    const yanked = r.yanked ? 1 : 0
    const dep = explicitDeprecated(r)
    if (copyAll) {
      releaseVersions[i] = r.version
      releaseCreatedAts[i] = r.createdAt
      releaseShas[i] = sha
      releaseFilenames[i] = fname
      releaseYanked[i] = yanked
      releaseDeprecateds[i] = dep
    } else {
      releaseVersions.push(r.version)
      releaseCreatedAts.push(r.createdAt)
      releaseShas.push(sha)
      releaseFilenames.push(fname)
      releaseYanked[i] = yanked
      releaseDeprecateds.push(dep)
    }
  }
  return {
    releaseVersions,
    releaseCreatedAts,
    releaseShas,
    releaseFilenames,
    releaseYanked,
    releaseDeprecateds,
  }
}

function concatSegments(segments: readonly Uint8Array[], totalBytes: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(totalBytes))
  let offset = 0
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    out.set(seg, offset)
    offset += seg.byteLength
  }
  return out
}

function encodeTailBytes(primary: Release | undefined): Uint8Array<ArrayBuffer> {
  const tail: Record<string, unknown> = { readme: '' }
  if (primary) {
    for (let i = 0; i < TOP_LEVEL_LIFT_FIELDS.length; i++) {
      const field = TOP_LEVEL_LIFT_FIELDS[i]!
      const value = primary.metadata[field]
      if (value !== undefined) tail[field] = value
    }
  }
  return encodeUtf8(`},${JSON.stringify(tail).slice(1)}`)
}

function samePrimary(a: PrimarySnapshot | null, b: PrimarySnapshot | null): boolean {
  if (!a || !b) return a === b
  return (
    a.version === b.version &&
    a.createdAt === b.createdAt &&
    a.sha256 === b.sha256 &&
    a.readme === b.readme &&
    a.description === b.description
  )
}

export function assemblePackumentEntry(
  pkg: PackageInfo,
  base: string,
  abbreviated: boolean,
  contentType: string,
  etag: string,
  tagNames: readonly string[],
  tagVersions: readonly string[],
  diff: ReleaseDiffPlan,
  prev: PackumentCacheEntry | undefined,
): PackumentCacheEntry {
  const releases = pkg.releases
  const reusablePrev = prev && prev.incremental && prev.view.base === base ? prev : undefined
  const matchedPrefixLen = reusablePrev ? diff.matchedPrefixLen : 0
  const identicalReleases = reusablePrev !== undefined && diff.identicalReleases
  const slotMatched = reusablePrev ? diff.slotMatched : null
  const snap = identicalReleases
    ? {
        releaseVersions: reusablePrev.releaseVersions,
        releaseCreatedAts: reusablePrev.releaseCreatedAts,
        releaseShas: reusablePrev.releaseShas,
        releaseFilenames: reusablePrev.releaseFilenames,
        releaseYanked: reusablePrev.releaseYanked,
        releaseDeprecateds: reusablePrev.releaseDeprecateds,
      }
    : buildReleaseSnapshot(releases, reusablePrev, matchedPrefixLen, slotMatched)

  if (
    !checkUniqueAndEligible(
      releases,
      abbreviated,
      matchedPrefixLen,
      reusablePrev?.releaseVersions,
      slotMatched,
    )
  ) {
    const bytes = encodeUtf8(JSON.stringify(buildPackument(pkg, base, abbreviated)))
    return {
      view: makeResponseView(base, etag, bytes, contentType, 'Accept, Authorization'),
      updatedAt: pkg.updatedAt,
      revision: snapshotRevision(pkg),
      tagNames,
      tagVersions,
      ...snap,
      releaseHashes: diff.releaseHashes,
      incremental: false,
      versionsStart: 0,
      versionsEnd: 0,
      timeStart: 0,
      timeEnd: 0,
      tailStart: 0,
      primary: null,
      versionStarts: EMPTY_UINT32,
      versionEnds: EMPTY_UINT32,
      timeStarts: null,
      timeEnds: null,
    }
  }

  const segments: Uint8Array[] = []
  let totalBytes = 0
  const sink: SegmentSink = {
    push(seg) {
      if (seg.byteLength === 0) return
      segments.push(seg)
      totalBytes += seg.byteLength
    },
    length: () => totalBytes,
  }

  const nameJson = JSON.stringify(pkg.name)
  const modifiedJson = JSON.stringify(pkg.updatedAt)
  const distTagsJson = JSON.stringify(cleanDistTags(pkg.tags))
  sink.push(
    encodeUtf8(
      abbreviated
        ? `{"name":${nameJson},"modified":${modifiedJson},"dist-tags":${distTagsJson},"versions":{`
        : `{"_id":${nameJson},"name":${nameJson},"dist-tags":${distTagsJson},"versions":{`,
    ),
  )

  const versionsStart = totalBytes
  const { versionStarts, versionEnds } = appendVersionsSection(
    sink,
    pkg,
    base,
    abbreviated,
    reusablePrev,
    matchedPrefixLen,
    identicalReleases,
    slotMatched,
  )
  const versionsEnd = totalBytes

  let timeStart = 0
  let timeEnd = 0
  let tailStart = 0
  let timeStarts: Uint32Array | null = null
  let timeEnds: Uint32Array | null = null
  let primarySnap: PrimarySnapshot | null = null

  if (abbreviated) {
    sink.push(CLOSE_ABBREV_BYTES)
  } else {
    const createdJson = JSON.stringify(releases[0]?.createdAt ?? pkg.updatedAt)
    sink.push(encodeUtf8(`},"time":{"created":${createdJson},"modified":${modifiedJson}`))
    timeStart = totalBytes
    const timeRes = appendTimeSection(sink, releases, reusablePrev, matchedPrefixLen, identicalReleases)
    timeStarts = timeRes.timeStarts
    timeEnds = timeRes.timeEnds
    timeEnd = totalBytes
    tailStart = totalBytes

    const primary = selectPrimaryRelease(pkg)
    primarySnap = primary
      ? {
          version: primary.version,
          createdAt: primary.createdAt,
          sha256: primary.files[0]?.sha256 ?? '',
          readme: primary.metadata.readme,
          description: primary.metadata.description,
        }
      : null
    const canReuseTail =
      reusablePrev !== undefined &&
      reusablePrev.tailStart > 0 &&
      samePrimary(reusablePrev.primary, primarySnap)
    sink.push(
      canReuseTail ? reusablePrev.view.bytes.subarray(reusablePrev.tailStart) : encodeTailBytes(primary),
    )
  }

  const bytes = concatSegments(segments, totalBytes)
  return {
    view: makeResponseView(base, etag, bytes, contentType, 'Accept, Authorization'),
    updatedAt: pkg.updatedAt,
    revision: snapshotRevision(pkg),
    tagNames,
    tagVersions,
    ...snap,
    releaseHashes: diff.releaseHashes,
    incremental: true,
    versionsStart,
    versionsEnd,
    timeStart,
    timeEnd,
    tailStart,
    primary: primarySnap,
    versionStarts,
    versionEnds,
    timeStarts,
    timeEnds,
  }
}
