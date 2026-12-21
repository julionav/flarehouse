import { describe, expect, it } from 'vitest'
import { testRegistry } from '../../../tests/harness.ts'
import type { Grant, PackageInfo } from '../../contract.ts'
import { owner } from '../../core/access.ts'
import { registry } from '../../core/registry.ts'
import { memoryStore } from '../../storage/memory.ts'
import { handle } from './index.ts'
import {
  buildPackument,
  clearNpmReadCaches,
  INSTALL_V1_MEDIA_TYPE,
  respondDistTags,
  respondPackument,
  respondSearch,
  respondSingleVersion,
} from './packument.ts'
import { parseNpmRoute, validateSemver } from './path.ts'
import { buildPublishBody } from './test-utils.ts'

import { BASE, makeRelease } from './read-fixture.ts'

describe('npm read-path incremental caches, validators, and authorization', () => {
  it('matches buildPackument byte-for-byte across cold, warm, dist-tag, +1 publish, yank, and UTF-8', async () => {
    clearNpmReadCaches()
    const name = '@acme/inc-exact'
    const baseReleases = [
      makeRelease(name, '1.0.0', 0),
      makeRelease(name, '1.1.0', 1),
      makeRelease(name, '1.2.0', 2),
    ]
    const states: PackageInfo[] = [
      // 1. Cold build
      {
        format: 'npm',
        name,
        updatedAt: '2026-06-01T00:00:00.000Z',
        tags: { latest: '1.2.0' },
        releases: baseReleases,
      },
      // 2. Warm identical hit
      {
        format: 'npm',
        name,
        updatedAt: '2026-06-01T00:00:00.000Z',
        tags: { latest: '1.2.0' },
        releases: baseReleases,
      },
      // 3. Dist-tag move (same latest -> reuses versions, time, and tail!)
      {
        format: 'npm',
        name,
        updatedAt: '2026-06-01T00:01:00.000Z',
        tags: { latest: '1.2.0', stable: '1.1.0' },
        releases: baseReleases,
      },
      // 4. Dist-tag move changing latest (must update lifted top-level description/readme!)
      {
        format: 'npm',
        name,
        updatedAt: '2026-06-01T00:02:00.000Z',
        tags: { latest: '1.0.0', stable: '1.1.0' },
        releases: baseReleases,
      },
      // 5. Append +1 new version
      {
        format: 'npm',
        name,
        updatedAt: '2026-06-01T00:03:00.000Z',
        tags: { latest: '2.0.0', stable: '1.1.0' },
        releases: [...baseReleases, makeRelease(name, '2.0.0', 3)],
      },
      // 6. Yank middle version 1.1.0
      {
        format: 'npm',
        name,
        updatedAt: '2026-06-01T00:04:00.000Z',
        tags: { latest: '2.0.0', stable: '1.1.0' },
        releases: [
          baseReleases[0]!,
          { ...baseReleases[1]!, yanked: true },
          baseReleases[2]!,
          makeRelease(name, '2.0.0', 3),
        ],
      },
      // 7. Unyank middle version 1.1.0 and yank first version 1.0.0
      {
        format: 'npm',
        name,
        updatedAt: '2026-06-01T00:05:00.000Z',
        tags: { latest: '2.0.0', stable: '1.1.0' },
        releases: [
          { ...baseReleases[0]!, yanked: true },
          baseReleases[1]!,
          baseReleases[2]!,
          makeRelease(name, '2.0.0', 3),
        ],
      },
    ]

    for (const abbreviated of [false, true]) {
      const accept = abbreviated ? INSTALL_V1_MEDIA_TYPE : 'application/json'
      let prevEtag: string | null = null
      for (let i = 0; i < states.length; i++) {
        const pkg = states[i]!
        const res = await respondPackument(
          new Request(`${BASE}/${name.replace('/', '%2f')}`, { headers: { accept } }),
          pkg,
          BASE,
        )
        expect(res.status).toBe(200)
        const text = await res.text()
        const expected = JSON.stringify(buildPackument(pkg, BASE, abbreviated))
        expect(text, `mismatch at state ${i} (abbreviated=${abbreviated})`).toBe(expected)

        const etag = res.headers.get('etag')!
        expect(etag).toBeTruthy()
        if (i === 1) {
          expect(etag).toBe(prevEtag)
        } else if (i > 1) {
          expect(etag).not.toBe(prevEtag)
        }
        prevEtag = etag

        // ETag must be deterministic even after cache clear (cold vs warm)
        const notMod = await respondPackument(
          new Request(`${BASE}/${name.replace('/', '%2f')}`, {
            headers: { accept, 'if-none-match': etag },
          }),
          pkg,
          BASE,
        )
        expect(notMod.status).toBe(304)
      }

      // Clear cache and confirm cold ETag matches warm ETag identically
      const lastPkg = states.at(-1)!
      clearNpmReadCaches()
      const coldNotMod = await respondPackument(
        new Request(`${BASE}/${name.replace('/', '%2f')}`, {
          headers: { accept, 'if-none-match': prevEtag! },
        }),
        lastPkg,
        BASE,
      )
      expect(coldNotMod.status).toBe(304)
      expect(coldNotMod.headers.get('etag')).toBe(prevEtag)
    }
  })

  it('caches large (>512 KiB) packuments, single-version reads, dist-tags 304, and invalidates on origin/state change', async () => {
    clearNpmReadCaches()
    const name = '@acme/big-readme'
    const bigReadme = '# Big\n' + 'x'.repeat(600 * 1024)
    const pkg: PackageInfo = {
      format: 'npm',
      name,
      updatedAt: '2026-06-01T00:00:00.000Z',
      tags: { latest: '1.0.0' },
      releases: [makeRelease(name, '1.0.0', 0, { readme: bigReadme })],
    }

    const r1 = await respondPackument(
      new Request(`${BASE}/${name}`, { headers: { accept: 'application/json' } }),
      pkg,
      BASE,
    )
    expect(r1.status).toBe(200)
    const bytes1 = await r1.arrayBuffer()
    expect(bytes1.byteLength).toBeGreaterThan(600 * 1024)

    // HEAD on cached >512 KiB packument includes exact content-length
    const head = await respondPackument(
      new Request(`${BASE}/${name}`, { method: 'HEAD', headers: { accept: 'application/json' } }),
      pkg,
      BASE,
    )
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe(String(bytes1.byteLength))

    // Different base origin MUST rewrite dist.tarball and produce distinct ETag
    const otherBase = 'https://other.example.test/npm'
    const rOther = await respondPackument(
      new Request(`${otherBase}/${name}`, { headers: { accept: 'application/json' } }),
      pkg,
      otherBase,
    )
    expect(rOther.headers.get('etag')).not.toBe(r1.headers.get('etag'))
    const otherDoc = (await rOther.json()) as { versions: Record<string, { dist: { tarball: string } }> }
    expect(otherDoc.versions['1.0.0']!.dist.tarball.startsWith(`${otherBase}/`)).toBe(true)

    // Single version caching + invalidation on yank + weak ETag 304
    const sv1 = await respondSingleVersion(new Request(`${BASE}/${name}/latest`), pkg, 'latest', BASE)
    expect(sv1.status).toBe(200)
    const svEtag = sv1.headers.get('etag')!
    const sv304 = await respondSingleVersion(
      new Request(`${BASE}/${name}/latest`, { headers: { 'if-none-match': `W/${svEtag}` } }),
      pkg,
      'latest',
      BASE,
    )
    expect(sv304.status).toBe(304)

    const yankedPkg: PackageInfo = {
      ...pkg,
      releases: [{ ...pkg.releases[0]!, yanked: true }],
    }
    const svYanked = await respondSingleVersion(
      new Request(`${BASE}/${name}/latest`, { headers: { 'if-none-match': svEtag } }),
      yankedPkg,
      'latest',
      BASE,
    )
    expect(svYanked.status).toBe(200)
    expect(svYanked.headers.get('etag')).not.toBe(svEtag)
    expect(((await svYanked.json()) as { deprecated?: string }).deprecated).toBe(
      'This version has been yanked.',
    )

    // Dist-tags ETag + 304 + invalidation on tag update
    const dt1 = respondDistTags(new Request(`${BASE}/-/package/${name}/dist-tags`), pkg)
    expect(dt1.status).toBe(200)
    const dtEtag = dt1.headers.get('etag')!
    expect(
      respondDistTags(
        new Request(`${BASE}/-/package/${name}/dist-tags`, { headers: { 'if-none-match': dtEtag } }),
        pkg,
      ).status,
    ).toBe(304)
    const dtMoved = respondDistTags(
      new Request(`${BASE}/-/package/${name}/dist-tags`, { headers: { 'if-none-match': dtEtag } }),
      { ...pkg, tags: { latest: '1.0.0', beta: '1.0.0' } },
    )
    expect(dtMoved.status).toBe(200)
    expect(await dtMoved.json()).toEqual({ latest: '1.0.0', beta: '1.0.0' })
  })

  it('enforces read grants even when packument, single-version, and search caches are warm', async () => {
    clearNpmReadCaches()
    const store = memoryStore()
    const call = (rawPath: string, init?: RequestInit, grants?: readonly Grant[]) => {
      const identity = { id: 'tok', owner: grants === undefined, grants: [...(grants ?? [])] }
      return testRegistry('npm', handle, identity, store)(rawPath, init)
    }

    for (const pkgName of ['@acme/visible', '@secret/private']) {
      const { body } = await buildPublishBody({
        name: pkgName,
        version: '1.0.0',
        manifestExtra: { description: `Shared keyword flarehouse for ${pkgName}`, keywords: ['flarehouse'] },
      })
      expect(
        (await call(`/${pkgName.replace('/', '%2f')}`, { method: 'PUT', body: JSON.stringify(body) })).status,
      ).toBe(201)
    }

    // Warm all read caches as owner
    expect((await call('/@secret%2fprivate', { headers: { accept: INSTALL_V1_MEDIA_TYPE } })).status).toBe(
      200,
    )
    expect((await call('/@secret%2fprivate', { headers: { accept: 'application/json' } })).status).toBe(200)
    expect((await call('/@secret%2fprivate/latest')).status).toBe(200)
    expect((await call('/-/package/@secret%2fprivate/dist-tags')).status).toBe(200)
    const ownerSearch = (await (await call('/-/v1/search?text=flarehouse')).json()) as { total: number }
    expect(ownerSearch.total).toBe(2)

    // Restricted token MUST still be denied on warm caches and see only authorized packages in search
    const acmeOnly: Grant[] = [{ format: 'npm', pattern: '@acme/*', actions: ['read'] }]
    expect(
      (await call('/@secret%2fprivate', { headers: { accept: INSTALL_V1_MEDIA_TYPE } }, acmeOnly)).status,
    ).toBe(403)
    expect(
      (await call('/@secret%2fprivate', { headers: { accept: 'application/json' } }, acmeOnly)).status,
    ).toBe(403)
    expect((await call('/@secret%2fprivate/latest', undefined, acmeOnly)).status).toBe(403)
    expect((await call('/-/package/@secret%2fprivate/dist-tags', undefined, acmeOnly)).status).toBe(403)

    const restrictedSearch = (await (
      await call('/-/v1/search?text=flarehouse', undefined, acmeOnly)
    ).json()) as {
      total: number
      objects: Array<{ package: { name: string } }>
    }
    expect(restrictedSearch.total).toBe(1)
    expect(restrictedSearch.objects.map((o) => o.package.name)).toEqual(['@acme/visible'])

    // Verify HEAD on search and pagination windowing
    const headSearch = await call('/-/v1/search?text=flarehouse', { method: 'HEAD' }, acmeOnly)
    expect(headSearch.status).toBe(200)

    const admin = registry({
      store,
      request: new Request(BASE),
      format: 'npm',
      identity: owner,
      origin: new URL(BASE).origin,
    })
    const allPkgs = await admin.list()
    const paged = respondSearch(
      new Request(`${BASE}/-/v1/search?text=flarehouse&size=1&from=1`),
      allPkgs,
      BASE,
    )
    const pagedBody = (await paged.json()) as { total: number; objects: Array<{ package: { name: string } }> }
    expect(pagedBody.total).toBe(2)
    expect(pagedBody.objects).toHaveLength(1)
  })

  it('preserves strict semver and route validation on fast paths', () => {
    expect(validateSemver('0.0.0')).toBe('0.0.0')
    expect(validateSemver('1.2.3')).toBe('1.2.3')
    expect(validateSemver('12.345.6789')).toBe('12.345.6789')
    expect(validateSemver('1.0.0-alpha.1+build.42')).toBe('1.0.0-alpha.1+build.42')

    for (const bad of ['01.0.0', '1.02.0', '1.0.03', 'v1.0.0', '1.0', '99999999999999999999.0.0', ' 1.0.0']) {
      expect(() => validateSemver(bad), `expected ${bad} to fail`).toThrow()
    }

    expect(parseNpmRoute('/@acme/pkg/-/pkg-1.2.3.tgz')).toEqual({
      kind: 'tarball',
      name: '@acme/pkg',
      version: '1.2.3',
      filename: 'pkg-1.2.3.tgz',
    })
    expect(() => parseNpmRoute('/@acme/pkg/-/pkg-01.2.3.tgz')).toThrow()
    // Repeat invalid path to confirm errors are never cached
    expect(() => parseNpmRoute('/@acme/pkg/-/pkg-01.2.3.tgz')).toThrow()
  })
})
