import { formats } from '../contract.ts'
import type { Format, PackageInfo } from '../contract.ts'
import { extractDependencies, isOciManifestRelease, latestReleaseOf, tagsForVersion } from './formats.ts'
import {
  extractDescription,
  formatToolSuccess,
  getReadablePackage,
  listReadableAcrossFormats,
  summarizePackage,
  totalBytesOf,
} from './tools-shared.ts'
import type { McpToolResult, RegistryProvider } from './types.ts'
import {
  extractMetadataStrings,
  parseBoundedInt,
  parseEnum,
  parseFormat,
  parseOptionalBoolean,
  parseOptionalFormat,
  parseOptionalString,
  parsePackageName,
  parseQuery,
  rejectUnknownKeys,
  sanitizeMetadata,
} from './validate.ts'

export async function runRegistryInfo(
  args: Record<string, unknown>,
  registryFor: RegistryProvider,
): Promise<McpToolResult> {
  rejectUnknownKeys(args, [])
  const results = await listReadableAcrossFormats(registryFor, formats, true)
  let actor: string | null = null
  let totalReadablePackages = 0
  const formatSummaries: Record<string, unknown>[] = []

  for (const entry of results) {
    if (entry.registry && actor === null) {
      actor = entry.registry.actor
    }
    totalReadablePackages += entry.packages.length
    formatSummaries.push({
      format: entry.format,
      baseUrl: entry.registry ? entry.registry.base : null,
      accessible: entry.accessible,
      readablePackageCount: entry.packages.length,
    })
  }

  return formatToolSuccess({
    actor,
    readOnly: true,
    totalReadablePackages,
    formats: formatSummaries,
  })
}

export async function runListPackages(
  args: Record<string, unknown>,
  registryFor: RegistryProvider,
): Promise<McpToolResult> {
  rejectUnknownKeys(args, ['format', 'prefix', 'sort', 'limit', 'offset'])
  const format = parseOptionalFormat(args.format)
  const prefix = parseOptionalString(args.prefix, 'prefix', 128)
  const sort = parseEnum(args.sort, 'sort', ['name', 'updated', 'releases'] as const, 'name')
  const limit = parseBoundedInt(args.limit, 'limit', 1, 200, 50)
  const offset = parseBoundedInt(args.offset, 'offset', 0, 10000, 0)

  const targetFormats: readonly Format[] = format ? [format] : formats
  const perFormat = await listReadableAcrossFormats(registryFor, targetFormats, !format)
  const allPackages: PackageInfo[] = []
  for (const entry of perFormat) {
    for (const pkg of entry.packages) allPackages.push(pkg)
  }

  const lowerPrefix = prefix?.toLowerCase()
  const filtered = lowerPrefix
    ? allPackages.filter((pkg) => pkg.name.toLowerCase().startsWith(lowerPrefix))
    : allPackages

  if (sort === 'updated') {
    filtered.sort(
      (a, b) =>
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.format.localeCompare(b.format) ||
        a.name.localeCompare(b.name),
    )
  } else if (sort === 'releases') {
    filtered.sort(
      (a, b) =>
        b.releases.length - a.releases.length ||
        a.format.localeCompare(b.format) ||
        a.name.localeCompare(b.name),
    )
  } else {
    filtered.sort((a, b) => a.format.localeCompare(b.format) || a.name.localeCompare(b.name))
  }

  const page = filtered.slice(offset, offset + limit)

  return formatToolSuccess({
    format: format ?? 'all',
    prefix: prefix ?? null,
    sort,
    total: filtered.length,
    offset,
    limit,
    hasMore: offset + page.length < filtered.length,
    packages: page.map(summarizePackage),
  })
}

export async function runSearchPackages(
  args: Record<string, unknown>,
  registryFor: RegistryProvider,
): Promise<McpToolResult> {
  rejectUnknownKeys(args, ['query', 'format', 'includeYanked', 'limit'])
  const query = parseQuery(args.query)
  const format = parseOptionalFormat(args.format)
  const includeYanked = parseOptionalBoolean(args.includeYanked, 'includeYanked', false)
  const limit = parseBoundedInt(args.limit, 'limit', 1, 100, 25)

  const lowerQuery = query.toLowerCase()
  const terms = lowerQuery.split(/\s+/).filter((t) => t.length > 0)
  const targetFormats: readonly Format[] = format ? [format] : formats
  const perFormat = await listReadableAcrossFormats(registryFor, targetFormats, !format)

  const hits: Array<{ score: number; pkg: PackageInfo; matchedIn: string[] }> = []

  for (const entry of perFormat) {
    for (const pkg of entry.packages) {
      const nameLower = pkg.name.toLowerCase()
      const matchedFields = new Set<string>()
      const unmatchedTerms: string[] = []

      for (const term of terms) {
        if (nameLower.includes(term)) {
          matchedFields.add('name')
        } else {
          unmatchedTerms.push(term)
        }
      }

      // Lazy secondary field inspection only when at least one term didn't match the name.
      if (unmatchedTerms.length > 0) {
        const tagEntries = Object.entries(pkg.tags).map(([k, v]) => `${k} ${v}`.toLowerCase())
        const releases = includeYanked ? pkg.releases : pkg.releases.filter((r) => !r.yanked)
        let metaLower: string[] | null = null
        let allMatched = true

        for (const term of unmatchedTerms) {
          let termMatched = false
          if (tagEntries.some((t) => t.includes(term))) {
            matchedFields.add('tags')
            termMatched = true
          }
          if (releases.some((r) => r.version.toLowerCase().includes(term))) {
            matchedFields.add('versions')
            termMatched = true
          }
          if (releases.some((r) => r.files.some((f) => f.name.toLowerCase().includes(term)))) {
            matchedFields.add('files')
            termMatched = true
          }
          if (!termMatched) {
            if (metaLower === null) {
              const metaStrings: string[] = []
              for (const rel of releases.slice(-5)) {
                extractMetadataStrings(rel.metadata, metaStrings, 60, 3)
              }
              metaLower = metaStrings.map((s) => s.toLowerCase())
            }
            if (metaLower.some((m) => m.includes(term))) {
              matchedFields.add('metadata')
              termMatched = true
            }
          }
          if (!termMatched) {
            allMatched = false
            break
          }
        }

        if (!allMatched) continue
      }

      let score = 0
      if (nameLower === lowerQuery) score += 100
      else if (nameLower.startsWith(lowerQuery)) score += 60
      else if (nameLower.includes(lowerQuery)) score += 45
      else if (matchedFields.has('name')) {
        score += 35
        const nameTokens = nameLower.split(/[@/._:-]+/).filter((t) => t.length > 0)
        if (terms.every((t) => nameTokens.includes(t))) {
          score += 20
        }
      }

      if (matchedFields.has('tags')) score += 25
      if (matchedFields.has('versions')) score += 20
      if (matchedFields.has('files')) score += 15
      if (matchedFields.has('metadata')) score += 10

      hits.push({ score, pkg, matchedIn: [...matchedFields].sort() })
    }
  }

  hits.sort(
    (a, b) =>
      b.score - a.score ||
      a.pkg.name.length - b.pkg.name.length ||
      a.pkg.format.localeCompare(b.pkg.format) ||
      a.pkg.name.localeCompare(b.pkg.name),
  )

  const page = hits.slice(0, limit)
  return formatToolSuccess({
    query,
    format: format ?? 'all',
    total: hits.length,
    returned: page.length,
    results: page.map(({ score, pkg, matchedIn }) => {
      const latest = latestReleaseOf(pkg)
      return {
        format: pkg.format,
        name: pkg.name,
        score,
        matchedIn,
        latestVersion: latest?.version ?? null,
        description: extractDescription(latest),
        tags: pkg.tags,
        releaseCount: pkg.releases.length,
        updatedAt: pkg.updatedAt,
      }
    }),
  })
}

export async function runGetPackage(
  args: Record<string, unknown>,
  registryFor: RegistryProvider,
): Promise<McpToolResult> {
  rejectUnknownKeys(args, ['format', 'name'])
  const format = parseFormat(args.format)
  const name = parsePackageName(args.name)
  const { registry, pkg } = await getReadablePackage(registryFor, format, name)

  const latest = latestReleaseOf(pkg)
  let totalFiles = 0
  let totalBytes = 0
  const releaseSummaries = [...pkg.releases].reverse().map((rel) => {
    const bytes = totalBytesOf(rel.files)
    totalFiles += rel.files.length
    totalBytes += bytes
    return {
      version: rel.version,
      createdAt: rel.createdAt,
      publisher: rel.publisher,
      yanked: Boolean(rel.yanked),
      tags: tagsForVersion(pkg, rel.version),
      fileCount: rel.files.length,
      totalBytes: bytes,
      ...(pkg.format === 'oci' ? { ociKind: isOciManifestRelease(rel) ? 'manifest' : 'blob' } : {}),
    }
  })

  return formatToolSuccess({
    format: pkg.format,
    name: pkg.name,
    baseUrl: registry.base,
    updatedAt: pkg.updatedAt,
    latestVersion: latest?.version ?? null,
    description: extractDescription(latest),
    tags: pkg.tags,
    releaseCount: pkg.releases.length,
    totalFiles,
    totalBytes,
    dependencies: extractDependencies(pkg.format, latest),
    latestMetadata: latest ? sanitizeMetadata(latest.metadata) : null,
    releases: releaseSummaries,
  })
}

export async function runListVersions(
  args: Record<string, unknown>,
  registryFor: RegistryProvider,
): Promise<McpToolResult> {
  rejectUnknownKeys(args, ['format', 'name', 'includeYanked', 'order', 'limit', 'offset'])
  const format = parseFormat(args.format)
  const name = parsePackageName(args.name)
  const includeYanked = parseOptionalBoolean(args.includeYanked, 'includeYanked', true)
  const order = parseEnum(args.order, 'order', ['newest', 'oldest'] as const, 'newest')
  const limit = parseBoundedInt(args.limit, 'limit', 1, 200, 50)
  const offset = parseBoundedInt(args.offset, 'offset', 0, 10000, 0)

  const { pkg } = await getReadablePackage(registryFor, format, name)

  const ordered = order === 'newest' ? [...pkg.releases].reverse() : [...pkg.releases]
  const filtered = includeYanked ? ordered : ordered.filter((r) => !r.yanked)
  const page = filtered.slice(offset, offset + limit)

  return formatToolSuccess({
    format: pkg.format,
    name: pkg.name,
    tags: pkg.tags,
    order,
    includeYanked,
    total: filtered.length,
    offset,
    limit,
    hasMore: offset + page.length < filtered.length,
    versions: page.map((rel) => ({
      version: rel.version,
      createdAt: rel.createdAt,
      publisher: rel.publisher,
      yanked: Boolean(rel.yanked),
      tags: tagsForVersion(pkg, rel.version),
      fileCount: rel.files.length,
      totalBytes: totalBytesOf(rel.files),
      ...(pkg.format === 'oci' ? { ociKind: isOciManifestRelease(rel) ? 'manifest' : 'blob' } : {}),
      metadata: sanitizeMetadata(rel.metadata),
    })),
  })
}
