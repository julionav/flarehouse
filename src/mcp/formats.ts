import type { FileInfo, Format, PackageInfo, Release } from '../contract.ts'
import { encodePathSegments, isRecord } from './validate.ts'

export interface ResolvedRelease {
  release: Release
  resolvedVia: 'version' | 'tag' | 'latest'
  matchedTag: string | null
}

export function isOciManifestRelease(release: Release): boolean {
  return release.files.some((f) => f.name === 'manifest')
}

export function isCompleteGoRelease(release: Release): boolean {
  const v = release.version
  let hasInfo = false
  let hasMod = false
  let hasZip = false
  for (const f of release.files) {
    if (f.name === `${v}.info`) hasInfo = true
    else if (f.name === `${v}.mod`) hasMod = true
    else if (f.name === `${v}.zip`) hasZip = true
  }
  return hasInfo && hasMod && hasZip
}

export function canonicalNameCandidates(format: Format, name: string): string[] {
  const candidates: string[] = [name]
  const add = (value: string) => {
    if (value.length > 0 && !candidates.includes(value)) {
      candidates.push(value)
    }
  }

  switch (format) {
    case 'pypi':
      add(name.toLowerCase().replace(/[-_.]+/g, '-'))
      break
    case 'nuget':
      add(name.toLowerCase())
      break
    case 'cargo': {
      const lower = name.toLowerCase()
      add(lower)
      if (lower.includes('_')) add(lower.replaceAll('_', '-'))
      if (lower.includes('-')) add(lower.replaceAll('-', '_'))
      break
    }
    case 'maven': {
      const colonIdx = name.indexOf(':')
      if (colonIdx > 0 && colonIdx < name.length - 1) {
        add(`${name.slice(0, colonIdx)}/${name.slice(colonIdx + 1)}`)
      }
      break
    }
    default:
      break
  }

  return candidates
}

export function latestReleaseOf(pkg: PackageInfo): Release | null {
  if (pkg.releases.length === 0) return null
  if (Object.hasOwn(pkg.tags, 'latest')) {
    const taggedVersion = pkg.tags.latest
    const tagged = pkg.releases.find((r) => r.version === taggedVersion)
    if (tagged && !tagged.yanked) return tagged
  }

  // Format-aware preference: OCI prefers manifest releases over raw layer blobs;
  // Go prefers complete (.info + .mod + .zip) releases.
  if (pkg.format === 'oci') {
    for (let i = pkg.releases.length - 1; i >= 0; i -= 1) {
      const candidate = pkg.releases[i]!
      if (!candidate.yanked && isOciManifestRelease(candidate)) return candidate
    }
  } else if (pkg.format === 'go') {
    for (let i = pkg.releases.length - 1; i >= 0; i -= 1) {
      const candidate = pkg.releases[i]!
      if (!candidate.yanked && isCompleteGoRelease(candidate)) return candidate
    }
  }

  for (let i = pkg.releases.length - 1; i >= 0; i -= 1) {
    const candidate = pkg.releases[i]!
    if (!candidate.yanked) return candidate
  }
  return pkg.releases[pkg.releases.length - 1] ?? null
}

export function latestVersionOf(pkg: PackageInfo): string | null {
  return latestReleaseOf(pkg)?.version ?? null
}

export function tagsForVersion(pkg: PackageInfo, version: string): string[] {
  const out: string[] = []
  for (const [tag, target] of Object.entries(pkg.tags)) {
    if (target === version) out.push(tag)
  }
  return out.sort()
}

export function resolveRelease(pkg: PackageInfo, versionOrTag?: string): ResolvedRelease | null {
  if (pkg.releases.length === 0) return null

  if (versionOrTag === undefined) {
    if (Object.hasOwn(pkg.tags, 'latest')) {
      const tagged = pkg.releases.find((r) => r.version === pkg.tags.latest)
      if (tagged && !tagged.yanked) {
        return { release: tagged, resolvedVia: 'latest', matchedTag: 'latest' }
      }
    }
    const latest = latestReleaseOf(pkg)
    return latest ? { release: latest, resolvedVia: 'latest', matchedTag: null } : null
  }

  const exact = pkg.releases.find((r) => r.version === versionOrTag)
  if (exact) {
    return { release: exact, resolvedVia: 'version', matchedTag: null }
  }

  if (Object.hasOwn(pkg.tags, versionOrTag)) {
    const targetVersion = pkg.tags[versionOrTag]
    const tagged = pkg.releases.find((r) => r.version === targetVersion)
    if (tagged) {
      return { release: tagged, resolvedVia: 'tag', matchedTag: versionOrTag }
    }
  }

  return null
}

function escapeGoBang(input: string): string {
  let out = ''
  for (const ch of input) {
    if (ch >= 'A' && ch <= 'Z') {
      out += `!${ch.toLowerCase()}`
    } else {
      out += ch
    }
  }
  return out
}

export function escapeGoModulePath(modulePath: string): string {
  return encodePathSegments(escapeGoBang(modulePath))
}

export function escapeGoSegment(segment: string): string {
  return encodeURIComponent(escapeGoBang(segment))
}

export function splitMavenCoordinate(name: string): {
  groupId: string
  artifactId: string
  groupPath: string
} {
  const colonIdx = name.indexOf(':')
  if (colonIdx > 0 && colonIdx < name.length - 1) {
    const groupId = name.slice(0, colonIdx)
    const artifactId = name.slice(colonIdx + 1)
    return { groupId, artifactId, groupPath: groupId.replaceAll('.', '/') }
  }
  const segments = name.split('/')
  if (segments.length >= 2) {
    const artifactId = segments[segments.length - 1]!
    const groupId = segments.slice(0, -1).join('.')
    return {
      groupId,
      artifactId,
      groupPath: groupId.replaceAll('.', '/'),
    }
  }
  return { groupId: name, artifactId: name, groupPath: name.replaceAll('.', '/') }
}

export function downloadUrlFor(
  format: Format,
  base: string,
  pkgName: string,
  release: Release,
  file: FileInfo,
): string {
  const trimmedBase = base.replace(/\/+$/, '')
  switch (format) {
    case 'npm':
      return `${trimmedBase}/${encodePathSegments(pkgName)}/-/${encodeURIComponent(file.name)}`
    case 'cargo':
      return `${trimmedBase}/api/v1/crates/${encodeURIComponent(pkgName)}/${encodeURIComponent(release.version)}/download`
    case 'pypi':
      return `${trimmedBase}/packages/${encodeURIComponent(pkgName)}/${encodeURIComponent(release.version)}/${encodeURIComponent(file.name)}`
    case 'oci':
      if (file.name === 'manifest') {
        return `${trimmedBase}/${encodePathSegments(pkgName)}/manifests/${encodeURIComponent(release.version).replace('%3A', ':')}`
      }
      if (file.name === 'blob') {
        return `${trimmedBase}/${encodePathSegments(pkgName)}/blobs/${encodeURIComponent(release.version).replace('%3A', ':')}`
      }
      return `${trimmedBase}/${encodePathSegments(pkgName)}/blobs/${encodeURIComponent(file.name)}`
    case 'maven': {
      const { groupPath, artifactId } = splitMavenCoordinate(pkgName)
      return `${trimmedBase}/${encodePathSegments(groupPath)}/${encodeURIComponent(artifactId)}/${encodeURIComponent(release.version)}/${encodeURIComponent(file.name)}`
    }
    case 'nuget':
      return `${trimmedBase}/v3-flatcontainer/${encodeURIComponent(pkgName.toLowerCase())}/${encodeURIComponent(release.version.toLowerCase())}/${encodeURIComponent(file.name)}`
    case 'go':
      return `${trimmedBase}/${escapeGoModulePath(pkgName)}/@v/${escapeGoSegment(file.name)}`
    case 'generic':
      // Real Flarehouse generic route: /generic/<encodedName>/<version>/<filename> (3 segments)
      return `${trimmedBase}/${encodeURIComponent(pkgName)}/${encodeURIComponent(release.version)}/${encodeURIComponent(file.name)}`
  }
}

export interface NormalizedDependency {
  name: string
  requirement: string
  kind: string
  optional?: boolean
}

export function extractDependencies(format: Format, release: Release | null): NormalizedDependency[] {
  if (!release || !isRecord(release.metadata)) return []
  const meta = release.metadata
  const out: NormalizedDependency[] = []

  if (format === 'npm') {
    const groups: ReadonlyArray<readonly [string, string, boolean]> = [
      ['dependencies', 'runtime', false],
      ['peerDependencies', 'peer', false],
      ['optionalDependencies', 'optional', true],
    ]
    for (const [field, kind, optional] of groups) {
      const raw = meta[field]
      if (!isRecord(raw)) continue
      for (const [dep, req] of Object.entries(raw)) {
        if (typeof req === 'string' && out.length < 100) {
          out.push(
            optional
              ? { name: dep, requirement: req, kind, optional: true }
              : { name: dep, requirement: req, kind },
          )
        }
      }
    }
    return out
  }

  if (format === 'cargo' && Array.isArray(meta.deps)) {
    for (const item of meta.deps) {
      if (!isRecord(item) || out.length >= 100) continue
      const depName = typeof item.name === 'string' ? item.name : null
      const req =
        typeof item.req === 'string'
          ? item.req
          : typeof item.version_req === 'string'
            ? item.version_req
            : null
      if (!depName || !req) continue
      const kind = typeof item.kind === 'string' ? item.kind : 'normal'
      out.push({
        name: depName,
        requirement: req,
        kind,
        ...(item.optional === true ? { optional: true } : {}),
      })
    }
    return out
  }

  if (format === 'nuget' && Array.isArray(meta.dependencyGroups)) {
    for (const group of meta.dependencyGroups) {
      if (!isRecord(group) || !Array.isArray(group.dependencies)) continue
      const tfm = typeof group.targetFramework === 'string' ? group.targetFramework : 'any'
      for (const dep of group.dependencies) {
        if (!isRecord(dep) || out.length >= 100) continue
        if (typeof dep.id === 'string' && typeof dep.range === 'string') {
          out.push({ name: dep.id, requirement: dep.range, kind: tfm })
        }
      }
    }
    return out
  }

  if (
    format === 'pypi' &&
    typeof meta.requires_python === 'string' &&
    meta.requires_python.trim().length > 0
  ) {
    out.push({ name: 'python', requirement: meta.requires_python.trim(), kind: 'runtime' })
  }

  return out
}
