import { describe, expect, it } from 'vitest'
import type { PackageInfo } from '../../contract.ts'
import { fullCache, singleVersionCache } from './packument-cache.ts'
import { BASE, makeRelease } from './read-fixture.ts'
import {
  clearNpmReadCaches,
  INSTALL_V1_MEDIA_TYPE,
  respondDistTags,
  respondPackument,
  respondSingleVersion,
  respondSearch,
} from './packument.ts'

describe('npm read views', () => {
  it('refreshes cached search publisher and date even for identical package timestamps and bytes', async () => {
    const name = '@acme/snapshot'
    const release = makeRelease(name, '1.0.0', 0)
    const doc: PackageInfo = {
      format: 'npm',
      name,
      updatedAt: release.createdAt,
      tags: { latest: release.version },
      releases: [release],
    }
    const req = new Request(BASE + '/-/v1/search?text=flarehouse')
    const read = async (pkg: PackageInfo) => respondSearch(req, [pkg], BASE).json()
    expect(await read(doc)).toMatchObject({ objects: [{ package: { publisher: { username: 'owner' } } }] })
    const next = { ...release, publisher: 'ci', createdAt: '2026-01-03T12:00:00Z' }
    expect(await read({ ...doc, releases: [next] })).toMatchObject({
      objects: [{ package: { publisher: { username: 'ci' }, date: next.createdAt } }],
    })
  })
  it('rechecks mutable tags when a caller only freezes the wrapper', async () => {
    const name = '@acme/partial'
    const tags = { latest: '1.0.0' }
    const pkg = Object.freeze<PackageInfo>({
      format: 'npm',
      name,
      tags,
      updatedAt: '2026-01-01T00:00:00Z',
      releases: [makeRelease(name, '1.0.0', 0), makeRelease(name, '2.0.0', 1)],
    })
    const read = () => respondDistTags(new Request(BASE), pkg).json()
    expect(await read()).toEqual({ latest: '1.0.0' })
    tags.latest = '2.0.0'
    expect(await read()).toEqual({ latest: '2.0.0' })
  })
  it('reuses frozen views only within the bounded caches, origin and current grants', async () => {
    clearNpmReadCaches()
    const deepFreeze = <T>(value: T): T => {
      if (value && typeof value === 'object') {
        for (const key in value) {
          if (Object.hasOwn(value, key)) deepFreeze((value as Record<string, unknown>)[key])
        }
        Object.freeze(value)
      }
      return value
    }

    const pkgA = deepFreeze<PackageInfo>({
      format: 'npm',
      name: '@acme/frozen-a',
      updatedAt: '2026-06-01T00:00:00.000Z',
      tags: { latest: '1.0.0' },
      releases: [makeRelease('@acme/frozen-a', '1.0.0', 0)],
    })
    const pkgB = deepFreeze<PackageInfo>({
      format: 'npm',
      name: '@other/frozen-b',
      updatedAt: '2026-06-01T00:00:00.000Z',
      tags: { latest: '1.0.0' },
      releases: [makeRelease('@other/frozen-b', '1.0.0', 1)],
    })

    const warm = async () => {
      const req = new Request(BASE + '/@acme%2ffrozen-a')
      await (await respondPackument(req, pkgA, BASE)).arrayBuffer()
      await (await respondSingleVersion(req, pkgA, 'latest', BASE)).arrayBuffer()
      const full = fullCache.peek(pkgA.name)
      const version = singleVersionCache.peek(pkgA.name + '@1.0.0')
      expect(full).toBeDefined()
      expect(version).toBeDefined()
      return { full, version }
    }
    const original = await warm()
    fullCache.clear()
    singleVersionCache.clear()
    const rebuilt = await warm()
    expect(rebuilt.full).not.toBe(original.full)
    expect(rebuilt.version).not.toBe(original.version)
    // Warm frozen packument, single-version, and dist-tags views
    const c1 = await respondPackument(
      new Request(`${BASE}/@acme%2ffrozen-a`, { headers: { accept: INSTALL_V1_MEDIA_TYPE } }),
      pkgA,
      BASE,
    )
    const etagA = c1.headers.get('etag')!
    const c2 = await respondPackument(
      new Request(`${BASE}/@acme%2ffrozen-a`, {
        headers: { accept: INSTALL_V1_MEDIA_TYPE, 'if-none-match': etagA },
      }),
      pkgA,
      BASE,
    )
    expect(c2.status).toBe(304)

    // Different base on the same frozen PackageInfo MUST rewrite tarball URLs
    const altBase = 'https://alt.example.test/npm'
    const cAlt = await respondPackument(
      new Request(`${altBase}/@acme%2ffrozen-a`, { headers: { accept: INSTALL_V1_MEDIA_TYPE } }),
      pkgA,
      altBase,
    )
    const altDoc = (await cAlt.json()) as { versions: Record<string, { dist: { tarball: string } }> }
    expect(altDoc.versions['1.0.0']!.dist.tarball.startsWith(`${altBase}/`)).toBe(true)

    const sv1 = await respondSingleVersion(
      new Request(`${BASE}/@acme%2ffrozen-a/latest`),
      pkgA,
      'latest',
      BASE,
    )
    const sv2 = await respondSingleVersion(
      new Request(`${BASE}/@acme%2ffrozen-a/latest`, {
        headers: { 'if-none-match': sv1.headers.get('etag')! },
      }),
      pkgA,
      'latest',
      BASE,
    )
    expect(sv2.status).toBe(304)

    const dt1 = respondDistTags(new Request(`${BASE}/-/package/@acme%2ffrozen-a/dist-tags`), pkgA)
    const dt2 = respondDistTags(
      new Request(`${BASE}/-/package/@acme%2ffrozen-a/dist-tags`, {
        headers: { 'if-none-match': dt1.headers.get('etag')! },
      }),
      pkgA,
    )
    expect(dt2.status).toBe(304)

    // Search query cache with same-length different authorized package lists MUST NOT leak across grants
    const sA = (await respondSearch(
      new Request(`${BASE}/-/v1/search?text=flarehouse&size=20`),
      [pkgA],
      BASE,
    ).json()) as { objects: Array<{ package: { name: string } }> }
    const sB = (await respondSearch(
      new Request(`${BASE}/-/v1/search?text=flarehouse&size=20`),
      [pkgB],
      BASE,
    ).json()) as { objects: Array<{ package: { name: string } }> }
    expect(sA.objects.map((o) => o.package.name)).toEqual(['@acme/frozen-a'])
    expect(sB.objects.map((o) => o.package.name)).toEqual(['@other/frozen-b'])

    // Freshness: replacing frozen snapshot pkgA with updated version invalidates search query cache
    const pkgA2 = deepFreeze<PackageInfo>({
      ...pkgA,
      updatedAt: '2026-06-02T00:00:00.000Z',
      tags: { latest: '2.0.0' },
      releases: [...pkgA.releases, makeRelease('@acme/frozen-a', '2.0.0', 2)],
    })
    const sA2 = (await respondSearch(
      new Request(`${BASE}/-/v1/search?text=flarehouse&size=20`),
      [pkgA2],
      BASE,
    ).json()) as { objects: Array<{ package: { version: string } }> }
    expect(sA2.objects[0]!.package.version).toBe('2.0.0')
  })
})
