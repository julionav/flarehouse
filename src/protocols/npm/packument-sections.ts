import type { PackageInfo, Release } from '../../contract.ts'
import { encodeUtf8 } from './http.ts'
import type { PackumentCacheEntry } from './packument-cache.ts'
import { splitPackageName, tarballUrlPrefix } from './path.ts'
import { buildAbbreviatedVersionFast, buildFullVersionFast } from './version-format.ts'
const COMMA_BYTE = new Uint8Array([0x2c])

export interface SegmentSink {
  readonly push: (seg: Uint8Array) => void
  readonly length: () => number
}

function copySliceRun(
  sink: SegmentSink,
  sectionStart: number,
  prevBytes: Uint8Array,
  prevSectionStart: number,
  prevStarts: Uint32Array,
  prevEnds: Uint32Array,
  starts: Uint32Array,
  ends: Uint32Array,
  runStart: number,
  runEnd: number,
  commaBefore: boolean,
): void {
  if (commaBefore) sink.push(COMMA_BYTE)
  const srcStart = prevSectionStart + prevStarts[runStart]!
  const srcEnd = prevSectionStart + prevEnds[runEnd]!
  const delta = sink.length() - sectionStart - prevStarts[runStart]!
  sink.push(prevBytes.subarray(srcStart, srcEnd))
  for (let j = runStart; j <= runEnd; j++) {
    starts[j] = prevStarts[j]! + delta
    ends[j] = prevEnds[j]! + delta
  }
}

export function appendVersionsSection(
  sink: SegmentSink,
  pkg: PackageInfo,
  base: string,
  abbreviated: boolean,
  prev: PackumentCacheEntry | undefined,
  matchedPrefixLen: number,
  identicalReleases: boolean,
  slotMatched: Uint8Array | null,
): { readonly versionStarts: Uint32Array; readonly versionEnds: Uint32Array } {
  const sectionStart = sink.length()
  const prevBytes = prev?.view.bytes
  if (identicalReleases && prev && prevBytes) {
    sink.push(prevBytes.subarray(prev.versionsStart, prev.versionsEnd))
    return { versionStarts: prev.versionStarts, versionEnds: prev.versionEnds }
  }
  const releases = pkg.releases
  const n = releases.length
  const urlPrefix = tarballUrlPrefix(base, pkg.name)
  const { unscoped } = splitPackageName(pkg.name)
  const versionStarts = new Uint32Array(n)
  const versionEnds = new Uint32Array(n)

  let i = 0
  if (prev && prevBytes && matchedPrefixLen > 0) {
    copySliceRun(
      sink,
      sectionStart,
      prevBytes,
      prev.versionsStart,
      prev.versionStarts,
      prev.versionEnds,
      versionStarts,
      versionEnds,
      0,
      matchedPrefixLen - 1,
      false,
    )
    i = matchedPrefixLen
  }
  while (i < n) {
    if (prev && prevBytes && slotMatched && slotMatched[i] === 1) {
      let runEnd = i
      while (runEnd + 1 < n && slotMatched[runEnd + 1] === 1) runEnd++
      copySliceRun(
        sink,
        sectionStart,
        prevBytes,
        prev.versionsStart,
        prev.versionStarts,
        prev.versionEnds,
        versionStarts,
        versionEnds,
        i,
        runEnd,
        i > 0,
      )
      i = runEnd + 1
    } else {
      if (i > 0) sink.push(COMMA_BYTE)
      const r = releases[i]!
      const entryStart = sink.length() - sectionStart
      const versionObj = abbreviated
        ? buildAbbreviatedVersionFast(urlPrefix, unscoped, pkg.name, r)
        : buildFullVersionFast(urlPrefix, unscoped, pkg.name, r, false)
      sink.push(encodeUtf8(`${JSON.stringify(r.version)}:${JSON.stringify(versionObj)}`))
      versionStarts[i] = entryStart
      versionEnds[i] = sink.length() - sectionStart
      i++
    }
  }
  return { versionStarts, versionEnds }
}

export function appendTimeSection(
  sink: SegmentSink,
  releases: readonly Release[],
  prev: PackumentCacheEntry | undefined,
  matchedPrefixLen: number,
  identicalReleases: boolean,
): { readonly timeStarts: Uint32Array; readonly timeEnds: Uint32Array } {
  const sectionStart = sink.length()
  const n = releases.length
  const prevBytes = prev?.view.bytes
  const prevStarts = prev?.timeStarts ?? null
  const prevEnds = prev?.timeEnds ?? null
  const prevLen = prev && prevBytes && prevStarts && prevEnds ? prev.releaseVersions.length : 0

  let allTimeMatches = identicalReleases && prevStarts !== null && prevEnds !== null
  if (!allTimeMatches && prev && prevBytes && prevStarts && prevEnds && n === prevLen) {
    allTimeMatches = true
    for (let i = matchedPrefixLen; i < n; i++) {
      if (
        prev.releaseVersions[i] !== releases[i]!.version ||
        prev.releaseCreatedAts[i] !== releases[i]!.createdAt
      ) {
        allTimeMatches = false
        break
      }
    }
  }
  if (allTimeMatches && prev && prevBytes && prevStarts && prevEnds) {
    sink.push(prevBytes.subarray(prev.timeStart, prev.timeEnd))
    return { timeStarts: prevStarts, timeEnds: prevEnds }
  }

  const timeStarts = new Uint32Array(n)
  const timeEnds = new Uint32Array(n)
  let i = 0
  if (prev && prevBytes && prevStarts && prevEnds && matchedPrefixLen > 0) {
    copySliceRun(
      sink,
      sectionStart,
      prevBytes,
      prev.timeStart,
      prevStarts,
      prevEnds,
      timeStarts,
      timeEnds,
      0,
      matchedPrefixLen - 1,
      false,
    )
    i = matchedPrefixLen
  }
  while (i < n) {
    if (
      prev &&
      prevBytes &&
      prevStarts &&
      prevEnds &&
      i < prevLen &&
      prev.releaseVersions[i] === releases[i]!.version &&
      prev.releaseCreatedAts[i] === releases[i]!.createdAt
    ) {
      let runEnd = i
      while (
        runEnd + 1 < prevLen &&
        runEnd + 1 < n &&
        prev.releaseVersions[runEnd + 1] === releases[runEnd + 1]!.version &&
        prev.releaseCreatedAts[runEnd + 1] === releases[runEnd + 1]!.createdAt
      ) {
        runEnd++
      }
      copySliceRun(
        sink,
        sectionStart,
        prevBytes,
        prev.timeStart,
        prevStarts,
        prevEnds,
        timeStarts,
        timeEnds,
        i,
        runEnd,
        false,
      )
      i = runEnd + 1
    } else {
      const r = releases[i]!
      const entryStart = sink.length() - sectionStart
      sink.push(encodeUtf8(`,${JSON.stringify(r.version)}:${JSON.stringify(r.createdAt)}`))
      timeStarts[i] = entryStart
      timeEnds[i] = sink.length() - sectionStart
      i++
    }
  }
  return { timeStarts, timeEnds }
}
