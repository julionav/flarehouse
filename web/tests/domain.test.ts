import { Effect, Option } from 'effect'
import { describe, expect, it } from 'vitest'
import { formats } from '../../src/contract.ts'
import {
  fileDownloadUrl,
  formatBytes,
  hexToSriSha256,
  latestReleaseOf,
  metadataEntries,
  shortDigest,
  tagsForVersion,
} from '../domain/formatters.ts'
import {
  canSession,
  effectiveActionsForPackage,
  isTokenExpired,
  patternMatches,
  validateGrantPattern,
} from '../domain/permissions.ts'
import type { PackageInfo, Release, SessionInfo } from '../domain/schemas.ts'
import {
  buildEmptyRegistryGuide,
  buildInstallSnippets,
  escapeGoModulePath,
  packageCoordinate,
} from '../domain/snippets.ts'
import { AppRoute } from '../routes.ts'
import { FlarehouseApi } from '../services/api.ts'

describe('permissions', () => {
  it('matches exact names, wildcard *, and prefix /* patterns', () => {
    expect(patternMatches('*', '@org/pkg')).toBe(true)
    expect(patternMatches('@org/*', '@org/pkg')).toBe(true)
    expect(patternMatches('@org/*', '@org/sub/pkg')).toBe(true)
    expect(patternMatches('@org/*', '@org/')).toBe(false)
    expect(patternMatches('@org/*', '@other/pkg')).toBe(false)
    expect(patternMatches('exact-pkg', 'exact-pkg')).toBe(true)
    expect(patternMatches('exact-pkg', 'exact-pkg-2')).toBe(false)
  })

  it('computes effective actions for owner and scoped sessions', () => {
    const owner: SessionInfo = { id: 'owner', owner: true, grants: [] }
    expect(effectiveActionsForPackage(owner, 'npm', '@acme/ui')).toEqual(['read', 'publish', 'manage'])

    const scoped: SessionInfo = {
      id: 'tok_ci',
      owner: false,
      grants: [
        { format: 'npm', pattern: '@acme/*', actions: ['read', 'publish'] },
        { format: 'cargo', pattern: '*', actions: ['read'] },
      ],
    }
    expect(canSession(scoped, 'npm', '@acme/ui', 'publish')).toBe(true)
    expect(canSession(scoped, 'npm', '@acme/ui', 'manage')).toBe(false)
    expect(effectiveActionsForPackage(scoped, 'npm', '@acme/ui')).toEqual(['read', 'publish'])
    expect(effectiveActionsForPackage(scoped, 'cargo', 'serde')).toEqual(['read'])
    expect(effectiveActionsForPackage(scoped, 'pypi', 'requests')).toEqual([])
  })

  it('validates grant patterns and rejects forbidden segments', () => {
    expect(validateGrantPattern('*')).toBeNull()
    expect(validateGrantPattern('@acme/*')).toBeNull()
    expect(validateGrantPattern('github.com/acme/mod')).toBeNull()
    expect(validateGrantPattern('')).not.toBeNull()
    expect(validateGrantPattern('foo/*/bar')).not.toBeNull()
    expect(validateGrantPattern('/leading')).not.toBeNull()
    expect(validateGrantPattern('a/__proto__/b')).not.toBeNull()
    expect(validateGrantPattern('prototype')).not.toBeNull()
    expect(validateGrantPattern('constructor/*')).not.toBeNull()
  })

  it('detects token expiration accurately', () => {
    const now = Date.parse('2026-12-21T12:00:00.000Z')
    expect(isTokenExpired(null, now)).toBe(false)
    expect(isTokenExpired('2026-12-20T00:00:00.000Z', now)).toBe(true)
    expect(isTokenExpired('2026-12-22T00:00:00.000Z', now)).toBe(false)
  })
})

describe('formatters', () => {
  it('formats byte sizes and SHA-256 digests', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.00 KiB')
    expect(formatBytes(1024 * 1024 * 2.5)).toBe('2.50 MiB')

    const hex = 'a'.repeat(64)
    expect(shortDigest(hex)).toBe(`${'a'.repeat(12)}…aaaa`)
    expect(hexToSriSha256(hex)).toMatch(/^sha256-[A-Za-z0-9+/=]+$/)
  })

  it('resolves latest release and summarizes nested metadata', () => {
    const r1: Release = {
      version: '1.0.0',
      createdAt: '2026-12-01T00:00:00.000Z',
      publisher: 'owner',
      metadata: {
        description: 'Core library',
        license: 'MIT',
        repository: { url: 'https://example.invalid/repo' },
        dependencies: { a: '^1.0.0', b: '^2.0.0' },
      },
      files: [],
    }
    const r2: Release = {
      version: '1.1.0',
      createdAt: '2026-12-02T00:00:00.000Z',
      publisher: 'owner',
      metadata: {},
      files: [],
      yanked: true,
    }
    const pkg: PackageInfo = {
      format: 'npm',
      name: '@acme/core',
      updatedAt: '2026-12-02T00:00:00.000Z',
      tags: { stable: '1.0.0' },
      releases: [r1, r2],
    }
    expect(latestReleaseOf(pkg)?.version).toBe('1.0.0')
    expect(tagsForVersion(pkg, '1.0.0')).toEqual(['stable'])
    expect(metadataEntries(r1.metadata)).toEqual([
      { key: 'description', value: 'Core library' },
      { key: 'license', value: 'MIT' },
      { key: 'repository', value: 'https://example.invalid/repo' },
      { key: 'dependencies', value: '2 entries' },
    ])
  })

  it('builds safely encoded /api/file download URLs', () => {
    const url = fileDownloadUrl('npm', '@acme/core', '1.0.0', 'core-1.0.0.tgz')
    expect(url).toBe('/api/file?format=npm&name=%40acme%2Fcore&version=1.0.0&file=core-1.0.0.tgz')
  })
})

describe('snippets verified against scripts/smoke/*', () => {
  const sampleRelease: Release = {
    version: '1.2.3',
    createdAt: '2026-12-20T00:00:00.000Z',
    publisher: 'owner',
    metadata: {},
    files: [
      {
        name: 'pkg-1.2.3.tgz',
        size: 1024,
        sha256: 'b'.repeat(64),
        contentType: 'application/gzip',
      },
    ],
  }

  it('matches exact smoke-verified endpoints across all 8 formats', () => {
    for (const format of formats) {
      const pkg: PackageInfo = {
        format,
        name:
          format === 'npm'
            ? '@acme/kit'
            : format === 'go'
              ? 'example.invalid/flarehouse/Fixture'
              : 'acme-pkg',
        updatedAt: '2026-12-20T00:00:00.000Z',
        tags: { latest: '1.2.3' },
        releases: [sampleRelease],
      }
      const readOnly = buildInstallSnippets(pkg, sampleRelease, 'http://127.0.0.1:8787', false)
      const withPublish = buildInstallSnippets(pkg, sampleRelease, 'http://127.0.0.1:8787', true)
      expect(readOnly.length).toBeGreaterThan(0)
      expect(withPublish.length).toBeGreaterThanOrEqual(readOnly.length)
      expect(packageCoordinate(pkg, sampleRelease).length).toBeGreaterThan(0)

      const allCode = withPublish.map((s) => s.code).join('\n')
      expect(allCode).not.toMatch(
        /--extra-index-url|--api-key|--token |,direct|-H "Authorization|-p "\$FLAREHOUSE_TOKEN"/,
      )
      if (format === 'cargo') {
        expect(allCode).toContain('index = "sparse+http://127.0.0.1:8787/cargo/"')
        expect(allCode).toContain('global-credential-providers = ["cargo:token"]')
      }
      if (format === 'pypi') {
        expect(allCode).toContain('http://127.0.0.1:8787/pypi/simple/')
        expect(allCode).toContain('http://127.0.0.1:8787/pypi/legacy/')
      }
      if (format === 'nuget') {
        expect(allCode).toContain('http://127.0.0.1:8787/nuget/index.json')
        expect(allCode).not.toContain('/nuget/v3/index.json')
      }
      if (format === 'go') {
        expect(escapeGoModulePath('example.invalid/flarehouse/Fixture')).toBe(
          'example.invalid/flarehouse/!fixture',
        )
        expect(allCode).toContain('example.invalid/flarehouse/!fixture/@v/')
        expect(allCode).toContain('for ext in info mod zip')
      }
      if (format === 'oci') {
        expect(allCode).toContain('oras login --plain-http 127.0.0.1:8787')
        expect(allCode).toContain('oras pull --plain-http')
      }
    }

    expect(buildEmptyRegistryGuide('http://127.0.0.1:8787').length).toBe(5)
  })
})

describe('cursor pagination in FlarehouseApi', () => {
  it('follows cursor pages until completion while full metadata stays on /api/package', async () => {
    const mkPkg = (format: 'npm' | 'cargo' | 'generic', name: string): PackageInfo => ({
      format,
      name,
      updatedAt: '2026-12-20T00:00:00.000Z',
      tags: { latest: '1.0.0' },
      releases: [
        {
          version: '1.0.0',
          createdAt: '2026-12-20T00:00:00.000Z',
          publisher: 'owner',
          metadata: { description: `Full metadata for ${name}` },
          files: [],
        },
      ],
    })

    const layer = FlarehouseApi.layerMemory({
      initialSession: {
        id: 'owner',
        owner: true,
        grants: [{ format: '*', pattern: '*', actions: ['read', 'publish', 'manage'] }],
      },
      pageSize: 1,
      packages: [mkPkg('npm', '@a/one'), mkPkg('cargo', 'two'), mkPkg('generic', 'three')],
    })

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const api = yield* FlarehouseApi
        const firstPage = yield* api.listPackagesPage()
        const all = yield* api.listPackages
        const detail = yield* api.getPackage('npm', '@a/one')
        return { firstPage, all, detail }
      }).pipe(Effect.provide(layer)),
    )

    expect(result.firstPage.packages.length).toBe(1)
    expect(result.firstPage.cursor).toBeDefined()
    expect(result.firstPage.packages[0]?.releases[0]?.metadata).toEqual({})
    expect(result.all.length).toBe(3)
    expect(result.detail.releases[0]?.metadata).toEqual({ description: 'Full metadata for @a/one' })
  })
})

describe('routes', () => {
  it('parses and prints package detail routes with slashes and scopes', () => {
    const printed = AppRoute.print(
      AppRoute.Package({
        search: { format: 'npm', name: '@acme/ui', version: '2.0.0' },
      }),
    )
    const parsed = AppRoute.parse(printed)
    expect(Option.isSome(parsed)).toBe(true)
    if (Option.isSome(parsed)) {
      expect(parsed.value._tag).toBe('Package')
      if (parsed.value._tag === 'Package') {
        expect(parsed.value.search.format).toBe('npm')
        expect(parsed.value.search.name).toBe('@acme/ui')
        expect(parsed.value.search.version).toBe('2.0.0')
      }
    }
  })
})
