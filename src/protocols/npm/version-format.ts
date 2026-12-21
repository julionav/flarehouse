import { Predicate } from 'effect'
import type { PackageInfo, Release } from '../../contract.ts'
import { isReservedName } from './http.ts'
import { splitPackageName, tarballUrlPrefix } from './path.ts'

export const ABBREVIATED_FIELDS = [
  'dependencies',
  'acceptDependencies',
  'optionalDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'bundleDependencies',
  'bundledDependencies',
  'bin',
  'directories',
  'engines',
  'os',
  'cpu',
  'libc',
  '_hasShrinkwrap',
  'hasInstallScript',
  'funding',
] as const

export const TOP_LEVEL_LIFT_FIELDS = [
  'description',
  'readme',
  'readmeFilename',
  'homepage',
  'repository',
  'bugs',
  'keywords',
  'license',
  'author',
  'contributors',
  'maintainers',
] as const

const YANKED_DEPRECATION_MESSAGE = 'This version has been yanked.'

export function explicitDeprecated(release: Release): string | undefined {
  const value = release.metadata.deprecated
  return Predicate.isString(value) && value.length > 0 ? value : undefined
}

function buildDistWithPrefix(prefix: string, unscoped: string, release: Release): Record<string, unknown> {
  const filename = release.files[0]?.name ?? `${unscoped}-${release.version}.tgz`
  const dist: Record<string, unknown> = {
    tarball: `${prefix}${filename}`,
  }
  const rawDist = release.metadata.dist
  if (Predicate.isObject(rawDist)) {
    if (Predicate.isString(rawDist.shasum)) dist.shasum = rawDist.shasum
    if (Predicate.isString(rawDist.integrity)) dist.integrity = rawDist.integrity
    if (Predicate.isNumber(rawDist.fileCount)) dist.fileCount = rawDist.fileCount
    if (Predicate.isNumber(rawDist.unpackedSize)) dist.unpackedSize = rawDist.unpackedSize
  }
  return dist
}

function resolveDeprecated(release: Release): string | undefined {
  const explicit = explicitDeprecated(release)
  if (explicit !== undefined) return explicit
  if (release.yanked) return YANKED_DEPRECATION_MESSAGE
  return undefined
}

export function buildAbbreviatedVersionFast(
  prefix: string,
  unscoped: string,
  pkgName: string,
  release: Release,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: pkgName,
    version: release.version,
    dist: buildDistWithPrefix(prefix, unscoped, release),
  }

  const deprecated = resolveDeprecated(release)
  if (deprecated !== undefined) {
    out.deprecated = deprecated
  }

  const meta = release.metadata
  for (let i = 0; i < ABBREVIATED_FIELDS.length; i++) {
    const field = ABBREVIATED_FIELDS[i]!
    const val = meta[field]
    if (val !== undefined) {
      out[field] = val
    }
  }

  return out
}

export function buildAbbreviatedVersion(
  base: string,
  pkgName: string,
  release: Release,
): Record<string, unknown> {
  const { unscoped } = splitPackageName(pkgName)
  return buildAbbreviatedVersionFast(tarballUrlPrefix(base, pkgName), unscoped, pkgName, release)
}

export function buildFullVersionFast(
  prefix: string,
  unscoped: string,
  pkgName: string,
  release: Release,
  includeReadme: boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const meta = release.metadata
  for (const key in meta) {
    if (!Object.hasOwn(meta, key)) continue
    if (key === 'dist' || isReservedName(key)) continue
    if (!includeReadme && (key === 'readme' || key === 'readmeFilename')) continue
    out[key] = meta[key]
  }
  out._id = `${pkgName}@${release.version}`
  out.name = pkgName
  out.version = release.version
  out.dist = buildDistWithPrefix(prefix, unscoped, release)

  const deprecated = resolveDeprecated(release)
  if (deprecated !== undefined) {
    out.deprecated = deprecated
  }
  return out
}

export function buildFullVersion(
  base: string,
  pkgName: string,
  release: Release,
  includeReadme = false,
): Record<string, unknown> {
  const { unscoped } = splitPackageName(pkgName)
  return buildFullVersionFast(tarballUrlPrefix(base, pkgName), unscoped, pkgName, release, includeReadme)
}

export function selectPrimaryRelease(pkg: PackageInfo): Release | undefined {
  const latestVersion = pkg.tags.latest
  const releases = pkg.releases
  if (latestVersion !== undefined) {
    for (let i = releases.length - 1; i >= 0; i--) {
      if (releases[i]!.version === latestVersion) return releases[i]
    }
  }
  return releases[releases.length - 1]
}

export function cleanDistTags(tags: Record<string, string>): Record<string, string> {
  const distTags: Record<string, string> = Object.create(null) as Record<string, string>
  for (const tag in tags) {
    if (Object.hasOwn(tags, tag) && !isReservedName(tag)) {
      distTags[tag] = tags[tag]!
    }
  }
  return distTags
}

export function buildPackument(
  pkg: PackageInfo,
  base: string,
  abbreviated: boolean,
): Record<string, unknown> {
  const versions: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  const distTags = cleanDistTags(pkg.tags)
  const prefix = tarballUrlPrefix(base, pkg.name)
  const { unscoped } = splitPackageName(pkg.name)
  const releases = pkg.releases

  if (abbreviated) {
    for (let i = 0; i < releases.length; i++) {
      const release = releases[i]!
      if (isReservedName(release.version)) continue
      versions[release.version] = buildAbbreviatedVersionFast(prefix, unscoped, pkg.name, release)
    }
    return {
      name: pkg.name,
      modified: pkg.updatedAt,
      'dist-tags': distTags,
      versions,
    }
  }

  const time: Record<string, string> = Object.create(null) as Record<string, string>
  time.created = releases[0]?.createdAt ?? pkg.updatedAt
  time.modified = pkg.updatedAt

  for (let i = 0; i < releases.length; i++) {
    const release = releases[i]!
    if (isReservedName(release.version)) continue
    versions[release.version] = buildFullVersionFast(prefix, unscoped, pkg.name, release, false)
    time[release.version] = release.createdAt
  }

  const doc: Record<string, unknown> = {
    _id: pkg.name,
    name: pkg.name,
    'dist-tags': distTags,
    versions,
    time,
    readme: '',
  }

  const primary = selectPrimaryRelease(pkg)
  if (primary) {
    for (let i = 0; i < TOP_LEVEL_LIFT_FIELDS.length; i++) {
      const field = TOP_LEVEL_LIFT_FIELDS[i]!
      const value = primary.metadata[field]
      if (value !== undefined) {
        doc[field] = value
      }
    }
  }

  return doc
}
