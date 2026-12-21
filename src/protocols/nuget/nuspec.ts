import { HttpError } from '../../contract'
import type { Artifact } from '../../core/files'
import { segment } from '../../core/http'
import { childText, findChild, findChildren, parseXml } from '../../core/xml'
import { extractZipEntry, inspectZip } from '../../core/zip'

const MAX_NUSPEC_BYTES = 512 * 1024
const NUGET_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/
const NUGET_VERSION_PATTERN =
  /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

export interface NuGetDependency {
  id: string
  range: string
}

export interface NuGetDependencyGroup {
  targetFramework?: string
  dependencies: NuGetDependency[]
}

export interface NuSpecMetadata {
  id: string
  idLower: string
  version: string
  versionLower: string
  authors?: string
  description?: string
  title?: string
  copyright?: string
  releaseNotes?: string
  projectUrl?: string
  licenseExpression?: string
  licenseUrl?: string
  tags: string[]
  requireLicenseAcceptance: boolean
  dependencyGroups: NuGetDependencyGroup[]
}

export interface ParsedPackage {
  metadata: NuSpecMetadata
  nuspecBytes: Uint8Array
}

export interface ParsedNuGetVersion {
  parts: [number, number, number, number]
  prerelease: (number | string)[]
  normalized: string
  normalizedLower: string
}

export function validateNuGetId(raw: string): { id: string; idLower: string } {
  const id = raw.trim()
  if (
    id.length === 0 ||
    id.length > 100 ||
    !NUGET_ID_PATTERN.test(id) ||
    id.includes('..') ||
    Object.hasOwn(Object.prototype, id.toLowerCase()) ||
    id.toLowerCase() === 'prototype'
  ) {
    throw new HttpError(400, 'Invalid NuGet package ID')
  }
  const idLower = id.toLowerCase()
  segment(idLower, 'package')
  return { id, idLower }
}

export function parseNuGetVersion(raw: string): ParsedNuGetVersion {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 128) {
    throw new HttpError(400, 'Invalid NuGet version')
  }
  const match = NUGET_VERSION_PATTERN.exec(trimmed)
  if (!match) throw new HttpError(400, 'Invalid NuGet version')

  const p0 = Number(match[1])
  const p1 = match[2] !== undefined ? Number(match[2]) : 0
  const p2 = match[3] !== undefined ? Number(match[3]) : 0
  const p3 = match[4] !== undefined ? Number(match[4]) : 0
  if (
    !Number.isSafeInteger(p0) ||
    !Number.isSafeInteger(p1) ||
    !Number.isSafeInteger(p2) ||
    !Number.isSafeInteger(p3)
  ) {
    throw new HttpError(400, 'Invalid NuGet version number')
  }

  const pre = match[5]
  const base = p3 > 0 ? `${p0}.${p1}.${p2}.${p3}` : `${p0}.${p1}.${p2}`
  const normalized = pre ? `${base}-${pre}` : base
  const normalizedLower = normalized.toLowerCase()
  segment(normalizedLower, 'version')

  const prerelease: (number | string)[] = pre
    ? pre
        .toLowerCase()
        .split('.')
        .map((seg) => (/^\d+$/.test(seg) ? Number(seg) : seg))
    : []

  return {
    parts: [p0, p1, p2, p3],
    prerelease,
    normalized,
    normalizedLower,
  }
}

export function compareParsedNuGetVersions(va: ParsedNuGetVersion, vb: ParsedNuGetVersion): number {
  for (let i = 0; i < 4; i++) {
    if (va.parts[i] !== vb.parts[i]) return va.parts[i] - vb.parts[i]
  }
  const aPre = va.prerelease
  const bPre = vb.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1
  const max = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < max; i++) {
    if (i >= aPre.length) return -1
    if (i >= bPre.length) return 1
    const sa = aPre[i]
    const sb = bPre[i]
    if (typeof sa === 'number' && typeof sb === 'number') {
      if (sa !== sb) return sa - sb
    } else if (typeof sa === 'number') {
      return -1
    } else if (typeof sb === 'number') {
      return 1
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1
    }
  }
  return 0
}

export function compareNuGetVersions(a: string, b: string): number {
  return compareParsedNuGetVersions(parseNuGetVersion(a), parseNuGetVersion(b))
}

export function isPrerelease(version: string): boolean {
  return version.includes('-')
}

function normalizeRange(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim()
  if (trimmed.length === 0) return '(, )'
  if (trimmed.startsWith('[') || trimmed.startsWith('(')) return trimmed
  return `[${trimmed}, )`
}

export function parseNuSpec(nuspecBytes: Uint8Array): NuSpecMetadata {
  const root = parseXml(nuspecBytes)
  if (root.localName !== 'package') {
    throw new HttpError(400, 'Invalid nuspec: missing package root element')
  }
  const metaEl = findChild(root, 'metadata')
  if (!metaEl) {
    throw new HttpError(400, 'Invalid nuspec: missing metadata element')
  }

  const rawId = childText(metaEl, 'id')
  const rawVersion = childText(metaEl, 'version')
  if (!rawId || !rawVersion) {
    throw new HttpError(400, 'Invalid nuspec: id and version are required')
  }
  const { id, idLower } = validateNuGetId(rawId)
  const parsedVersion = parseNuGetVersion(rawVersion)

  const tagsRaw = childText(metaEl, 'tags') ?? ''
  const tags = tagsRaw
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .slice(0, 64)

  const licenseEl = findChild(metaEl, 'license')
  const licenseExpression =
    licenseEl && licenseEl.attributes.type?.toLowerCase() === 'expression'
      ? licenseEl.text.trim() || undefined
      : undefined

  const dependencyGroups: NuGetDependencyGroup[] = []
  const depsEl = findChild(metaEl, 'dependencies')
  if (depsEl) {
    const groups = findChildren(depsEl, 'group')
    for (const group of groups) {
      const targetFramework = group.attributes.targetFramework?.trim() || undefined
      const dependencies = findChildren(group, 'dependency')
        .map((dep) => {
          const depId = dep.attributes.id?.trim()
          if (!depId) return null
          return { id: depId, range: normalizeRange(dep.attributes.version) }
        })
        .filter((d): d is NuGetDependency => d !== null)
      dependencyGroups.push(targetFramework ? { targetFramework, dependencies } : { dependencies })
    }
    const ungrouped = findChildren(depsEl, 'dependency')
      .map((dep) => {
        const depId = dep.attributes.id?.trim()
        if (!depId) return null
        return { id: depId, range: normalizeRange(dep.attributes.version) }
      })
      .filter((d): d is NuGetDependency => d !== null)
    if (ungrouped.length > 0) {
      dependencyGroups.push({ dependencies: ungrouped })
    }
  }

  return {
    id,
    idLower,
    version: parsedVersion.normalized,
    versionLower: parsedVersion.normalizedLower,
    authors: childText(metaEl, 'authors'),
    description: childText(metaEl, 'description'),
    title: childText(metaEl, 'title'),
    copyright: childText(metaEl, 'copyright'),
    releaseNotes: childText(metaEl, 'releaseNotes'),
    projectUrl: childText(metaEl, 'projectUrl'),
    licenseExpression,
    licenseUrl: childText(metaEl, 'licenseUrl'),
    tags,
    requireLicenseAcceptance: childText(metaEl, 'requireLicenseAcceptance')?.toLowerCase() === 'true',
    dependencyGroups,
  }
}

export async function inspectNupkg(nupkgBytes: Artifact, unpackedLimit: number): Promise<ParsedPackage> {
  if (nupkgBytes.byteLength === 0) {
    throw new HttpError(400, 'Invalid nupkg size')
  }
  const entries = await inspectZip(nupkgBytes, 2048, unpackedLimit)
  const nuspecEntries = entries.filter(
    (entry) => !entry.name.includes('/') && entry.name.toLowerCase().endsWith('.nuspec'),
  )
  if (nuspecEntries.length !== 1) {
    throw new HttpError(400, 'nupkg must contain exactly one root .nuspec file')
  }
  const nuspecEntry = nuspecEntries[0]
  const nuspecBytes = await extractZipEntry(nupkgBytes, nuspecEntry, MAX_NUSPEC_BYTES)
  const metadata = parseNuSpec(nuspecBytes)

  if (nuspecEntry.name.toLowerCase() !== `${metadata.idLower}.nuspec`) {
    throw new HttpError(400, 'nuspec filename must match package ID')
  }
  return { metadata, nuspecBytes }
}
