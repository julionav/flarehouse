import { Predicate } from 'effect'
import { HttpError, type FileInfo, type PackageInfo } from '../../contract'
import { segment } from '../../core/http'

const DIST_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/
const PEP440_PARSE_RE =
  /^v?(?:(?<epoch>[0-9]+)!)?(?<release>[0-9]+(?:\.[0-9]+)*)(?:[-_.]?(?<preL>a|b|c|rc|alpha|beta|pre|preview)[-_.]?(?<preN>[0-9]*))?(?:(?:-(?<postN1>[0-9]+))|(?:[-_.]?(?<postL>post|rev|r)[-_.]?(?<postN2>[0-9]*)))?(?:[-_.]?(?<devL>dev)[-_.]?(?<devN>[0-9]*))?(?:\+(?<local>[a-z0-9]+(?:[-_.][a-z0-9]+)*))?$/i
const SHA256_RE = /^[a-f0-9]{64}$/i
const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

const PRE_LABEL_MAP: Record<string, string> = {
  a: 'a',
  alpha: 'a',
  b: 'b',
  beta: 'b',
  c: 'rc',
  pre: 'rc',
  preview: 'rc',
  rc: 'rc',
}

function normalizeInt(raw: string | undefined): string {
  if (!raw) return '0'
  const trimmed = raw.replace(/^0+(?=\d)/, '')
  return trimmed.length > 0 ? trimmed : '0'
}

export function canonicalizePep440Version(raw: string): string | null {
  const m = PEP440_PARSE_RE.exec(raw)
  if (!m?.groups) return null
  const { epoch, release, preL, preN, postN1, postL, postN2, devL, devN, local } = m.groups
  let out = ''
  if (epoch !== undefined) {
    const ep = normalizeInt(epoch)
    if (ep !== '0') out += `${ep}!`
  }
  out += release
    .split('.')
    .map((p) => normalizeInt(p))
    .join('.')
  if (preL !== undefined) {
    const mapped = PRE_LABEL_MAP[preL.toLowerCase()]
    if (!mapped) return null
    out += `${mapped}${normalizeInt(preN)}`
  }
  if (postN1 !== undefined) {
    out += `.post${normalizeInt(postN1)}`
  } else if (postL !== undefined) {
    out += `.post${normalizeInt(postN2)}`
  }
  if (devL !== undefined) {
    out += `.dev${normalizeInt(devN)}`
  }
  if (local !== undefined) {
    const localParts = local
      .toLowerCase()
      .split(/[-_.]/)
      .map((part) => (/^[0-9]+$/.test(part) ? normalizeInt(part) : part))
    out += `+${localParts.join('.')}`
  }
  return out
}

export const SIMPLE_JSON_TYPE = 'application/vnd.pypi.simple.v1+json'
export const SIMPLE_HTML_TYPE = 'application/vnd.pypi.simple.v1+html'
export const TEXT_HTML_TYPE = 'text/html'

export function isReservedName(value: string): boolean {
  return RESERVED_KEYS.has(value) || Object.hasOwn(Object.prototype, value)
}

export function normalizePackageName(raw: string): string {
  if (raw.length === 0 || raw.length > 255 || !DIST_NAME_RE.test(raw)) {
    throw new HttpError(400, 'Invalid package name')
  }
  const normalized = raw.toLowerCase().replace(/[-_.]+/g, '-')
  if (isReservedName(raw) || isReservedName(normalized)) {
    throw new HttpError(400, 'Invalid package name')
  }
  return segment(normalized, 'package')
}

export function validatePep440Version(raw: string): string {
  if (raw.length === 0 || raw.length > 128 || isReservedName(raw)) {
    throw new HttpError(400, 'Invalid package version')
  }
  const canonical = canonicalizePep440Version(raw)
  if (!canonical || canonical.length > 128 || isReservedName(canonical)) {
    throw new HttpError(400, 'Invalid package version')
  }
  return segment(canonical, 'version')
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

export function versionToken(value: string): string {
  return canonicalizePep440Version(value) ?? value.toLowerCase().replace(/^v/, '').replaceAll('_', '-')
}

export type DistributionKind = 'wheel' | 'sdist-targz' | 'sdist-zip'

export function validateDistributionFile(
  filename: string,
  normalizedName: string,
  version: string,
  bytes: Uint8Array,
): { filename: string; contentType: string; kind: DistributionKind } {
  if (filename.includes('/') || filename.includes('\\')) {
    throw new HttpError(400, 'Invalid filename')
  }
  const safeName = segment(filename, 'filename')
  if (bytes.byteLength < 2) {
    throw new HttpError(400, 'Empty or corrupt distribution archive')
  }

  const expectedVer = versionToken(version)

  if (safeName.endsWith('.whl')) {
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
      throw new HttpError(400, 'Wheel file must be a valid zip archive')
    }
    const stem = safeName.slice(0, -4)
    const parts = stem.split('-')
    if (parts.length !== 5 && parts.length !== 6) {
      throw new HttpError(400, 'Invalid wheel filename')
    }
    if (normalizePackageName(parts[0]) !== normalizedName) {
      throw new HttpError(400, 'Wheel filename does not match package name')
    }
    if (versionToken(parts[1]) !== expectedVer) {
      throw new HttpError(400, 'Wheel filename does not match package version')
    }
    return { filename: safeName, contentType: 'application/octet-stream', kind: 'wheel' }
  }

  if (safeName.endsWith('.tar.gz') || safeName.endsWith('.zip')) {
    const isTarGz = safeName.endsWith('.tar.gz')
    if (isTarGz && (bytes[0] !== 0x1f || bytes[1] !== 0x8b)) {
      throw new HttpError(400, 'Source distribution must be a valid gzip archive')
    }
    if (!isTarGz && (bytes[0] !== 0x50 || bytes[1] !== 0x4b)) {
      throw new HttpError(400, 'Source distribution must be a valid zip archive')
    }
    const stem = isTarGz ? safeName.slice(0, -7) : safeName.slice(0, -4)
    const lowerStem = stem.toLowerCase()
    const suffix = `-${version.toLowerCase()}`
    const altSuffix = `-${expectedVer}`
    let distPart: string | null = null
    if (lowerStem.endsWith(suffix) && stem.length > suffix.length) {
      distPart = stem.slice(0, stem.length - suffix.length)
    } else if (lowerStem.endsWith(altSuffix) && stem.length > altSuffix.length) {
      distPart = stem.slice(0, stem.length - altSuffix.length)
    }
    if (!distPart || normalizePackageName(distPart) !== normalizedName) {
      throw new HttpError(400, 'Source distribution filename does not match package name and version')
    }
    return {
      filename: safeName,
      contentType: isTarGz ? 'application/gzip' : 'application/zip',
      kind: isTarGz ? 'sdist-targz' : 'sdist-zip',
    }
  }

  throw new HttpError(400, 'Unsupported distribution format (expected .whl, .tar.gz, or .zip)')
}

export function validateSha256Field(value: string): string {
  if (!SHA256_RE.test(value)) {
    throw new HttpError(400, 'Invalid sha256_digest')
  }
  return value.toLowerCase()
}

export function isDistributionFile(file: FileInfo): boolean {
  return !file.name.endsWith('.metadata')
}

export function hasDistributionFiles(pkg: PackageInfo): boolean {
  return pkg.releases.some((r) => r.files.some(isDistributionFile))
}

export type SimpleFormat = { kind: 'json'; contentType: string } | { kind: 'html'; contentType: string }

interface AcceptEntry {
  type: string
  subtype: string
  q: number
}

function parseAccept(header: string): AcceptEntry[] {
  const entries: AcceptEntry[] = []
  for (const rawPart of header.split(',')) {
    const part = rawPart.trim()
    if (!part) continue
    const [media, ...params] = part.split(';').map((s) => s.trim())
    const slash = media.indexOf('/')
    if (slash <= 0) continue
    const type = media.slice(0, slash).toLowerCase()
    const subtype = media.slice(slash + 1).toLowerCase()
    let q = 1
    for (const p of params) {
      const eq = p.indexOf('=')
      if (eq > 0 && p.slice(0, eq).trim().toLowerCase() === 'q') {
        const parsed = Number(p.slice(eq + 1).trim())
        if (!Number.isNaN(parsed) && parsed >= 0 && parsed <= 1) {
          q = parsed
        }
      }
    }
    entries.push({ type, subtype, q })
  }
  return entries
}

function scoreMediaType(entries: AcceptEntry[], target: string): { q: number; specificity: number } {
  const [tType, tSub] = target.split('/')
  let bestSpec = -1
  let bestQ = 0
  for (const e of entries) {
    let spec = -1
    if (e.type === tType && e.subtype === tSub) spec = 3
    else if (e.type === tType && e.subtype === '*') spec = 2
    else if (e.type === '*' && e.subtype === '*') spec = 1
    if (spec < 0) continue
    if (spec > bestSpec || (spec === bestSpec && e.q > bestQ)) {
      bestSpec = spec
      bestQ = e.q
    }
  }
  return { q: bestQ, specificity: bestSpec }
}

export function negotiateSimpleFormat(acceptHeader: string | null): SimpleFormat {
  if (!acceptHeader || acceptHeader.trim().length === 0) {
    return { kind: 'html', contentType: `${TEXT_HTML_TYPE}; charset=utf-8` }
  }
  const entries = parseAccept(acceptHeader)
  if (entries.length === 0) {
    return { kind: 'html', contentType: `${TEXT_HTML_TYPE}; charset=utf-8` }
  }

  const candidates: Array<{
    target: string
    kind: 'json' | 'html'
    contentType: string
    defaultRank: number
  }> = [
    { target: SIMPLE_JSON_TYPE, kind: 'json', contentType: SIMPLE_JSON_TYPE, defaultRank: 1 },
    {
      target: SIMPLE_HTML_TYPE,
      kind: 'html',
      contentType: `${SIMPLE_HTML_TYPE}; charset=utf-8`,
      defaultRank: 2,
    },
    {
      target: TEXT_HTML_TYPE,
      kind: 'html',
      contentType: `${TEXT_HTML_TYPE}; charset=utf-8`,
      defaultRank: 3,
    },
  ]

  let chosen: (typeof candidates)[number] | null = null
  let chosenScore = { q: 0, specificity: -1 }

  for (const c of candidates) {
    const score = scoreMediaType(entries, c.target)
    if (score.q <= 0) continue
    if (
      !chosen ||
      score.q > chosenScore.q ||
      (score.q === chosenScore.q && score.specificity > chosenScore.specificity) ||
      (score.q === chosenScore.q &&
        score.specificity === chosenScore.specificity &&
        (score.specificity === 3 ? c.defaultRank < chosen.defaultRank : c.defaultRank > chosen.defaultRank))
    ) {
      chosen = c
      chosenScore = score
    }
  }

  if (!chosen) {
    throw new HttpError(406, 'Not acceptable')
  }
  return { kind: chosen.kind, contentType: chosen.contentType }
}

export function escapeHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function renderRootSimpleJson(packages: PackageInfo[]): string {
  const names = packages.map((p) => p.name).sort((a, b) => a.localeCompare(b))
  return JSON.stringify({
    meta: { 'api-version': '1.1' },
    projects: names.map((name) => ({ name })),
  })
}

export function renderRootSimpleHtml(base: string, packages: PackageInfo[]): string {
  const names = packages.map((p) => p.name).sort((a, b) => a.localeCompare(b))
  const links = names
    .map((name) => {
      const href = escapeHtml(`${base}/simple/${encodeURIComponent(name)}/`)
      return `    <a href="${href}">${escapeHtml(name)}</a>`
    })
    .join('\n')
  return [
    '<!DOCTYPE html>',
    '<html>',
    '  <head>',
    '    <meta name="pypi:repository-version" content="1.1">',
    '    <title>Simple Index</title>',
    '  </head>',
    '  <body>',
    links,
    '  </body>',
    '</html>',
    '',
  ].join('\n')
}

export function renderProjectSimpleJson(base: string, pkg: PackageInfo): string {
  const encodedName = encodeURIComponent(pkg.name)
  const files: Array<Record<string, unknown>> = []

  for (const release of pkg.releases) {
    const encodedVersion = encodeURIComponent(release.version)
    const meta = release.metadata
    const requiresPython =
      Predicate.isString(meta.requires_python) && meta.requires_python.length > 0
        ? meta.requires_python
        : undefined
    const yanked = release.yanked
      ? Predicate.isString(meta.yank_reason) && meta.yank_reason.length > 0
        ? meta.yank_reason
        : true
      : false

    const sidecars = new Map<string, FileInfo>()
    for (const f of release.files) {
      if (f.name.endsWith('.metadata')) {
        sidecars.set(f.name.slice(0, -'.metadata'.length), f)
      }
    }

    for (const file of release.files) {
      if (!isDistributionFile(file)) continue
      const entry: Record<string, unknown> = {
        filename: file.name,
        url: `${base}/packages/${encodedName}/${encodedVersion}/${encodeURIComponent(file.name)}`,
        hashes: { sha256: file.sha256 },
        size: file.size,
        'upload-time': release.createdAt,
        yanked,
      }
      if (requiresPython) {
        entry['requires-python'] = requiresPython
      }
      const sidecar = sidecars.get(file.name)
      if (sidecar) {
        const metaHashes = { sha256: sidecar.sha256 }
        entry['core-metadata'] = metaHashes
        entry['data-dist-info-metadata'] = metaHashes
      }
      files.push(entry)
    }
  }
  return JSON.stringify({
    meta: { 'api-version': '1.1' },
    name: pkg.name,
    files,
  })
}

export function renderProjectSimpleHtml(base: string, pkg: PackageInfo): string {
  const encodedName = encodeURIComponent(pkg.name)
  const links: string[] = []

  for (const release of pkg.releases) {
    const encodedVersion = encodeURIComponent(release.version)
    const meta = release.metadata
    const requiresPython =
      Predicate.isString(meta.requires_python) && meta.requires_python.length > 0
        ? meta.requires_python
        : undefined
    const yankReason =
      Predicate.isString(meta.yank_reason) && meta.yank_reason.length > 0 ? meta.yank_reason : ''

    const sidecars = new Map<string, FileInfo>()
    for (const f of release.files) {
      if (f.name.endsWith('.metadata')) {
        sidecars.set(f.name.slice(0, -'.metadata'.length), f)
      }
    }

    for (const file of release.files) {
      if (!isDistributionFile(file)) continue
      const url = `${base}/packages/${encodedName}/${encodedVersion}/${encodeURIComponent(file.name)}#sha256=${file.sha256}`
      const attrs = [`href="${escapeHtml(url)}"`]
      if (requiresPython) {
        attrs.push(`data-requires-python="${escapeHtml(requiresPython)}"`)
      }
      const sidecar = sidecars.get(file.name)
      if (sidecar) {
        const metaAttr = escapeHtml(`sha256=${sidecar.sha256}`)
        attrs.push(`data-core-metadata="${metaAttr}"`)
        attrs.push(`data-dist-info-metadata="${metaAttr}"`)
      }
      if (release.yanked) {
        attrs.push(`data-yanked="${escapeHtml(yankReason)}"`)
      }
      links.push(`    <a ${attrs.join(' ')}>${escapeHtml(file.name)}</a><br>`)
    }
  }

  const safeName = escapeHtml(pkg.name)
  return [
    '<!DOCTYPE html>',
    '<html>',
    '  <head>',
    '    <meta name="pypi:repository-version" content="1.1">',
    `    <title>Links for ${safeName}</title>`,
    '  </head>',
    '  <body>',
    `    <h1>Links for ${safeName}</h1>`,
    ...links,
    '  </body>',
    '</html>',
    '',
  ].join('\n')
}
