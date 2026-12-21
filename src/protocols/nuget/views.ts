import type { PackageInfo, Registry, Release } from '../../contract'
import { hex } from '../../core/http'
import {
  compareParsedNuGetVersions,
  isPrerelease,
  parseNuGetVersion,
  type NuGetDependencyGroup,
} from './nuspec'

const utf8 = new TextEncoder()
const serviceIndexCache = new Map<string, { bytes: Uint8Array<ArrayBuffer>; etag: string }>()
const MAX_CACHED_BASES = 16

export interface StoredNuGetMeta {
  id?: string
  version?: string
  authors?: string
  description?: string
  title?: string
  copyright?: string
  releaseNotes?: string
  projectUrl?: string
  licenseExpression?: string
  licenseUrl?: string
  tags?: string[]
  requireLicenseAcceptance?: boolean
  dependencyGroups?: NuGetDependencyGroup[]
}

export function metaOf(release: Release): StoredNuGetMeta {
  return release.metadata as StoredNuGetMeta
}

export function sortedReleases(pkg: PackageInfo): Release[] {
  if (pkg.releases.length <= 1) return [...pkg.releases]
  const decorated = pkg.releases.map((release) => ({
    release,
    parsed: parseNuGetVersion(release.version),
  }))
  decorated.sort((a, b) => compareParsedNuGetVersions(a.parsed, b.parsed))
  return decorated.map((item) => item.release)
}

export function buildServiceIndex(base: string) {
  return {
    version: '3.0.0',
    resources: [
      {
        '@id': `${base}/v3-flatcontainer/`,
        '@type': 'PackageBaseAddress/3.0.0',
        comment: 'Base URL of where NuGet packages are stored',
      },
      {
        '@id': `${base}/api/v2/package`,
        '@type': 'PackagePublish/2.0.0',
        comment: 'NuGet package publish endpoint',
      },
      {
        '@id': `${base}/v3/registration/`,
        '@type': 'RegistrationsBaseUrl',
        comment: 'Base URL of package registration metadata',
      },
      {
        '@id': `${base}/v3/registration/`,
        '@type': 'RegistrationsBaseUrl/3.0.0-beta',
        comment: 'Base URL of package registration metadata',
      },
      {
        '@id': `${base}/v3/registration/`,
        '@type': 'RegistrationsBaseUrl/3.0.0-rc',
        comment: 'Base URL of package registration metadata',
      },
      {
        '@id': `${base}/v3/registration/`,
        '@type': 'RegistrationsBaseUrl/3.6.0',
        comment: 'Base URL of package registration metadata',
      },
      {
        '@id': `${base}/query`,
        '@type': 'SearchQueryService',
        comment: 'Query endpoint of NuGet Search service',
      },
      {
        '@id': `${base}/query`,
        '@type': 'SearchQueryService/3.0.0-beta',
        comment: 'Query endpoint of NuGet Search service',
      },
      {
        '@id': `${base}/query`,
        '@type': 'SearchQueryService/3.5.0',
        comment: 'Query endpoint of NuGet Search service',
      },
      {
        '@id': `${base}/autocomplete`,
        '@type': 'SearchAutocompleteService',
        comment: 'Autocomplete endpoint of NuGet Search service',
      },
      {
        '@id': `${base}/autocomplete`,
        '@type': 'SearchAutocompleteService/3.0.0-beta',
        comment: 'Autocomplete endpoint of NuGet Search service',
      },
      {
        '@id': `${base}/autocomplete`,
        '@type': 'SearchAutocompleteService/3.5.0',
        comment: 'Autocomplete endpoint of NuGet Search service',
      },
    ],
  }
}

export async function cachedServiceIndex(base: string) {
  const cached = serviceIndexCache.get(base)
  if (cached) return cached
  const bytes = new Uint8Array(utf8.encode(JSON.stringify(buildServiceIndex(base))))
  const etag = `"${await hex('SHA-256', bytes)}"`
  if (serviceIndexCache.size >= MAX_CACHED_BASES) serviceIndexCache.clear()
  const entry = { bytes, etag }
  serviceIndexCache.set(base, entry)
  return entry
}

export function buildCatalogEntry(registry: Registry, pkg: PackageInfo, release: Release) {
  const idLower = pkg.name
  const versionLower = release.version
  const meta = metaOf(release)
  const packageContent = `${registry.base}/v3-flatcontainer/${idLower}/${versionLower}/${idLower}.${versionLower}.nupkg`
  const entry: Record<string, unknown> = {
    '@id': `${registry.base}/v3/registration/${idLower}/${versionLower}.json#catalog`,
    id: meta.id ?? idLower,
    version: meta.version ?? versionLower,
    authors: meta.authors ?? '',
    description: meta.description ?? '',
    listed: !release.yanked,
    published: release.createdAt,
    requireLicenseAcceptance: Boolean(meta.requireLicenseAcceptance),
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    packageContent,
  }
  if (meta.title) entry.title = meta.title
  if (meta.copyright) entry.copyright = meta.copyright
  if (meta.releaseNotes) entry.releaseNotes = meta.releaseNotes
  if (meta.projectUrl) entry.projectUrl = meta.projectUrl
  if (meta.licenseExpression) entry.licenseExpression = meta.licenseExpression
  if (meta.licenseUrl) entry.licenseUrl = meta.licenseUrl
  if (Array.isArray(meta.dependencyGroups) && meta.dependencyGroups.length > 0) {
    entry.dependencyGroups = meta.dependencyGroups.map((group) => ({
      ...(group.targetFramework ? { targetFramework: group.targetFramework } : {}),
      dependencies: group.dependencies.map((dep) => ({
        id: dep.id,
        range: dep.range,
      })),
    }))
  }
  return entry
}

export function buildSearchEntry(
  registry: Registry,
  pkg: PackageInfo,
  q: string,
  includePrerelease: boolean,
) {
  const eligible = sortedReleases(pkg).filter(
    (r) => !r.yanked && (includePrerelease || !isPrerelease(r.version)),
  )
  if (eligible.length === 0) return null
  const latest = eligible[eligible.length - 1]
  const meta = metaOf(latest)
  const displayId = meta.id ?? pkg.name
  const tags = Array.isArray(meta.tags) ? meta.tags : []
  const haystack = `${displayId} ${meta.description ?? ''} ${tags.join(' ')}`.toLowerCase()
  if (q.length > 0 && !haystack.includes(q)) return null
  return {
    '@id': `${registry.base}/v3/registration/${pkg.name}/index.json`,
    '@type': 'Package',
    registration: `${registry.base}/v3/registration/${pkg.name}/index.json`,
    id: displayId,
    version: meta.version ?? latest.version,
    description: meta.description ?? '',
    title: meta.title ?? displayId,
    authors: meta.authors ? meta.authors.split(',').map((a) => a.trim()) : [],
    tags,
    totalDownloads: 0,
    verified: false,
    versions: eligible.map((r) => ({
      version: metaOf(r).version ?? r.version,
      downloads: 0,
      '@id': `${registry.base}/v3/registration/${pkg.name}/${r.version}.json`,
    })),
  }
}
