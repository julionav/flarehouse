import type { Release } from '../../contract'

export function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

const QUALIFIER_ORDER: Record<string, number> = {
  alpha: 1,
  a: 1,
  beta: 2,
  b: 2,
  milestone: 3,
  m: 3,
  rc: 4,
  cr: 4,
  snapshot: 5,
  '': 6,
  ga: 6,
  final: 6,
  release: 6,
  sp: 7,
}

type VersionToken = number | string

interface ParsedMavenVersion {
  version: string
  tokens: VersionToken[]
  prerelease: boolean
}

function qualifierRank(token: string): number {
  return Object.hasOwn(QUALIFIER_ORDER, token) ? QUALIFIER_ORDER[token] : 6
}

function tokenizeVersion(version: string): ParsedMavenVersion {
  const tokens: VersionToken[] = []
  let prerelease = false
  let pos = 0
  const len = version.length

  while (pos < len) {
    const code = version.charCodeAt(pos)
    if (code >= 48 && code <= 57) {
      let num = code - 48
      pos++
      while (pos < len) {
        const c = version.charCodeAt(pos)
        if (c < 48 || c > 57) break
        num = num * 10 + (c - 48)
        pos++
      }
      tokens.push(num)
    } else if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
      const start = pos
      pos++
      while (pos < len) {
        const c = version.charCodeAt(pos)
        if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) break
        pos++
      }
      const word = version.slice(start, pos).toLowerCase()
      if (qualifierRank(word) < 6) prerelease = true
      tokens.push(word)
    } else {
      pos++
    }
  }
  return { version, tokens, prerelease }
}

function compareTokens(ta: VersionToken[], tb: VersionToken[]): number {
  const max = Math.max(ta.length, tb.length)
  for (let i = 0; i < max; i++) {
    const va = ta[i]
    const vb = tb[i]
    if (va === undefined && vb === undefined) return 0
    if (va === undefined) {
      if (typeof vb === 'number') return vb === 0 ? 0 : -1
      return qualifierRank('') - qualifierRank(vb)
    }
    if (vb === undefined) {
      if (typeof va === 'number') return va === 0 ? 0 : 1
      return qualifierRank(va) - qualifierRank('')
    }
    if (typeof va === 'number' && typeof vb === 'number') {
      if (va !== vb) return va - vb
    } else if (typeof va === 'number') {
      return 1
    } else if (typeof vb === 'number') {
      return -1
    } else if (va !== vb) {
      const ra = qualifierRank(va)
      const rb = qualifierRank(vb)
      if (ra !== rb) return ra - rb
      return va < vb ? -1 : 1
    }
  }
  return 0
}

export function compareMavenVersions(a: string, b: string): number {
  return compareTokens(tokenizeVersion(a).tokens, tokenizeVersion(b).tokens)
}

function formatLastUpdated(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '19700101000000'
  const pad = (n: number) => (n < 10 ? `0${n}` : String(n))
  return (
    String(date.getUTCFullYear()) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds())
  )
}

export function renderMavenMetadata(
  groupId: string,
  artifactId: string,
  releases: Release[],
  updatedAt: string,
): string {
  const parsed: ParsedMavenVersion[] = []
  for (const r of releases) {
    if (!r.yanked) parsed.push(tokenizeVersion(r.version))
  }
  parsed.sort((a, b) => compareTokens(a.tokens, b.tokens))

  const latest = parsed[parsed.length - 1].version
  let release = latest
  for (let i = parsed.length - 1; i >= 0; i--) {
    if (!parsed[i].prerelease) {
      release = parsed[i].version
      break
    }
  }

  const versionLines = parsed.map((item) => `      <version>${escapeXml(item.version)}</version>`).join('\n')
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<metadata modelVersion="1.1.0">',
    `  <groupId>${escapeXml(groupId)}</groupId>`,
    `  <artifactId>${escapeXml(artifactId)}</artifactId>`,
    '  <versioning>',
    `    <latest>${escapeXml(latest)}</latest>`,
    `    <release>${escapeXml(release)}</release>`,
    '    <versions>',
    versionLines,
    '    </versions>',
    `    <lastUpdated>${formatLastUpdated(updatedAt)}</lastUpdated>`,
    '  </versioning>',
    '</metadata>',
    '',
  ].join('\n')
}
