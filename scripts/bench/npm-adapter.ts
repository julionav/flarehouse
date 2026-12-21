import assert from 'node:assert/strict'
import { handle } from '../../src/protocols/npm/index.ts'
import { INSTALL_V1_MEDIA_TYPE } from '../../src/protocols/npm/packument.ts'
import { parseNpmRoute } from '../../src/protocols/npm/path.ts'
import type { PackageInfo, Release } from '../../src/contract.ts'
import { BASE, makeSyntheticPackage, makeMemoryRegistry, runBench, type BenchResult } from './npm-fixture.ts'

export async function runAdapterBenchmarks(): Promise<BenchResult[]> {
  const results: BenchResult[] = []

  // Fixture 1: Large package (500 versions, 100 KiB README -> ~690 KiB full packument, ~250 KiB corgi)
  const largePkg = makeSyntheticPackage('@bench/large', 500, 100_000)
  // Fixture 2: Workspace of 128 packages (30 versions each -> exceeds old 64-entry cache)
  const workspacePkgs = Array.from({ length: 128 }, (_, i) =>
    makeSyntheticPackage(`@bench/ws-${String(i).padStart(3, '0')}`, 30, 8_000),
  )
  // Fixture 3: 250 packages for search
  const searchPkgs = Array.from({ length: 250 }, (_, i) =>
    makeSyntheticPackage(`@bench/search-${String(i).padStart(3, '0')}`, 5, 1_000),
  )

  const map = new Map<string, PackageInfo>()
  map.set(largePkg.name, largePkg)
  for (const p of workspacePkgs) map.set(p.name, p)
  for (const p of searchPkgs) map.set(p.name, p)

  const callAdapter = async (path: string, headers?: HeadersInit): Promise<Response> => {
    const qIdx = path.indexOf('?')
    const pathname = qIdx >= 0 ? path.slice(0, qIdx) : path
    const req = new Request(`${BASE}${path}`, headers ? { headers } : undefined)
    const reg = makeMemoryRegistry(map, searchPkgs, pathname)
    return handle(req, reg)
  }

  // Sanity-check full vs corgi packument semantics
  const fullCheck = await callAdapter('/@bench%2flarge', { accept: 'application/json' })
  assert.equal(fullCheck.status, 200)
  const fullJson = (await fullCheck.json()) as {
    name: string
    versions: Record<string, unknown>
    readme: string
  }
  assert.equal(fullJson.name, '@bench/large')
  assert.equal(Object.keys(fullJson.versions).length, 500)
  assert.ok(fullJson.readme.length >= 100_000)

  const corgiCheck = await callAdapter('/@bench%2flarge', { accept: INSTALL_V1_MEDIA_TYPE })
  assert.equal(corgiCheck.status, 200)
  const corgiEtag = corgiCheck.headers.get('etag')
  assert.ok(corgiEtag)
  const corgiJson = (await corgiCheck.json()) as { name: string; versions: Record<string, unknown> }
  assert.equal(Object.keys(corgiJson.versions).length, 500)

  const fullEtag = fullCheck.headers.get('etag')!
  assert.notEqual(fullEtag, corgiEtag)

  // 1. Large 500v full packument (warm, >512 KiB)
  results.push(
    await runBench('adapter', 'large 500v full packument (warm)', 5, 120, async () => {
      const res = await callAdapter('/@bench%2flarge', { accept: 'application/json' })
      assert.equal(res.status, 200)
      return (await res.arrayBuffer()).byteLength
    }),
  )

  // 2. Large 500v corgi packument (warm)
  results.push(
    await runBench('adapter', 'large 500v install-v1 packument (warm)', 10, 300, async () => {
      const res = await callAdapter('/@bench%2flarge', { accept: INSTALL_V1_MEDIA_TYPE })
      assert.equal(res.status, 200)
      return (await res.arrayBuffer()).byteLength
    }),
  )

  // 3. Large 500v full packument after dist-tag update (incremental rebuild)
  results.push(
    await runBench('adapter', 'large 500v full after dist-tag move', 5, 80, async (i) => {
      const mutated: PackageInfo = {
        ...largePkg,
        updatedAt: `2026-06-01T00:01:${String(i % 60).padStart(2, '0')}.${String(i).padStart(3, '0')}Z`,
        tags: { ...largePkg.tags, canary: largePkg.releases[i % 25]!.version },
      }
      map.set(largePkg.name, mutated)
      const res = await callAdapter('/@bench%2flarge', { accept: 'application/json' })
      assert.equal(res.status, 200)
      return (await res.arrayBuffer()).byteLength
    }),
  )
  map.set(largePkg.name, largePkg)

  // 4. Large 500v install-v1 after new version publish (append 1 version to 500v pkg)
  const extraReleaseTemplate = largePkg.releases.at(-1)!
  results.push(
    await runBench('adapter', 'large 500v install-v1 after +1 publish', 5, 80, async (i) => {
      // Alternate between 500v and 501v so each step sees a new publish append
      map.set(largePkg.name, largePkg)
      await callAdapter('/@bench%2flarge', { accept: INSTALL_V1_MEDIA_TYPE })
      const nextVer = `2.0.${i}`
      const nextRelease: Release = {
        ...extraReleaseTemplate,
        version: nextVer,
        createdAt: `2026-06-02T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
        files: [
          {
            ...extraReleaseTemplate.files[0]!,
            name: `large-${nextVer}.tgz`,
            sha256: `f${i.toString(16).padStart(63, '0')}`,
          },
        ],
        metadata: { ...extraReleaseTemplate.metadata, version: nextVer },
      }
      const mutated: PackageInfo = {
        ...largePkg,
        updatedAt: nextRelease.createdAt,
        tags: { ...largePkg.tags, latest: nextVer },
        releases: [...largePkg.releases, nextRelease],
      }
      map.set(largePkg.name, mutated)
      const res = await callAdapter('/@bench%2flarge', { accept: INSTALL_V1_MEDIA_TYPE })
      assert.equal(res.status, 200)
      return (await res.arrayBuffer()).byteLength
    }),
  )
  map.set(largePkg.name, largePkg)

  // 5. Large 500v full packument after single release yank
  results.push(
    await runBench('adapter', 'large 500v full after 1-version yank', 5, 80, async (i) => {
      const targetIdx = i % 10
      const nextReleases = largePkg.releases.slice()
      nextReleases[targetIdx] = { ...nextReleases[targetIdx]!, yanked: i % 2 === 0 }
      const mutated: PackageInfo = {
        ...largePkg,
        updatedAt: `2026-06-03T00:00:${String(i % 60).padStart(2, '0')}.${String(i).padStart(3, '0')}Z`,
        releases: nextReleases,
      }
      map.set(largePkg.name, mutated)
      const res = await callAdapter('/@bench%2flarge', { accept: 'application/json' })
      assert.equal(res.status, 200)
      return (await res.arrayBuffer()).byteLength
    }),
  )
  map.set(largePkg.name, largePkg)

  // 6. 128-package workspace round-robin (install-v1, exceeds old 64-entry LRU)
  results.push(
    await runBench('adapter', '128-pkg workspace install-v1 (round-robin)', 128, 512, async (i) => {
      const p = workspacePkgs[i % workspacePkgs.length]!
      const res = await callAdapter(`/${p.name.replace('/', '%2f')}`, { accept: INSTALL_V1_MEDIA_TYPE })
      assert.equal(res.status, 200)
      return (await res.arrayBuffer()).byteLength
    }),
  )

  // 7. 128-package workspace round-robin (full, exceeds old 64-entry LRU)
  results.push(
    await runBench('adapter', '128-pkg workspace full (round-robin)', 128, 384, async (i) => {
      const p = workspacePkgs[i % workspacePkgs.length]!
      const res = await callAdapter(`/${p.name.replace('/', '%2f')}`, { accept: 'application/json' })
      assert.equal(res.status, 200)
      return (await res.arrayBuffer()).byteLength
    }),
  )

  // 8. Single-version metadata (latest of 500v pkg with 100 KiB README)
  results.push(
    await runBench('adapter', 'single version latest (500v, 100KB readme)', 10, 300, async () => {
      const res = await callAdapter('/@bench%2flarge/latest')
      assert.equal(res.status, 200)
      return (await res.arrayBuffer()).byteLength
    }),
  )

  // 9. Search across 250 packages (page of 20)
  results.push(
    await runBench('adapter', 'search 250 pkgs (text=flarehouse, size=20)', 10, 300, async () => {
      const res = await callAdapter('/-/v1/search?text=flarehouse&size=20&from=0')
      assert.equal(res.status, 200)
      return (await res.arrayBuffer()).byteLength
    }),
  )

  // 10. Conditional 304 Not Modified on 500v corgi packument
  const freshCorgi = await callAdapter('/@bench%2flarge', { accept: INSTALL_V1_MEDIA_TYPE })
  const freshCorgiEtag = freshCorgi.headers.get('etag')!
  results.push(
    await runBench('adapter', '304 Not Modified (500v install-v1)', 10, 500, async () => {
      const res = await callAdapter('/@bench%2flarge', {
        accept: INSTALL_V1_MEDIA_TYPE,
        'if-none-match': freshCorgiEtag,
      })
      assert.equal(res.status, 304)
      return 0
    }),
  )

  // 11. Route parsing (scoped packument + tarball URLs)
  results.push(
    await runBench('adapter', 'parseNpmRoute (scoped packument + tarball)', 50, 5000, (i) => {
      const route =
        i % 2 === 0 ? parseNpmRoute('/@bench%2flarge') : parseNpmRoute('/@bench/large/-/large-1.19.24.tgz')
      assert.ok(route.kind === 'package' || route.kind === 'tarball')
      return 0
    }),
  )

  // 12-14. Deep-frozen read-only snapshots (matching core/snapshots.ts contract)
  const deepFreeze = <T>(value: T): T => {
    if (value && typeof value === 'object') {
      for (const key in value) {
        if (Object.hasOwn(value, key)) deepFreeze((value as Record<string, unknown>)[key])
      }
      Object.freeze(value)
    }
    return value
  }
  const frozenLarge = deepFreeze(makeSyntheticPackage('@bench/frozen-large', 500, 100_000))
  const frozenSearchPkgs = Array.from({ length: 250 }, (_, i) =>
    deepFreeze(makeSyntheticPackage(`@bench/fsearch-${String(i).padStart(3, '0')}`, 5, 1_000)),
  )
  map.set(frozenLarge.name, frozenLarge)
  const callFrozenSearch = async (path: string): Promise<Response> => {
    const qIdx = path.indexOf('?')
    const pathname = qIdx >= 0 ? path.slice(0, qIdx) : path
    return handle(new Request(`${BASE}${path}`), makeMemoryRegistry(map, frozenSearchPkgs, pathname))
  }

  const frozenCorgi0 = await callAdapter('/@bench%2ffrozen-large', { accept: INSTALL_V1_MEDIA_TYPE })
  const frozenCorgiEtag = frozenCorgi0.headers.get('etag')!
  await frozenCorgi0.arrayBuffer()

  results.push(
    await runBench('adapter', 'frozen 500v install-v1 packument (warm)', 10, 500, async () => {
      const res = await callAdapter('/@bench%2ffrozen-large', { accept: INSTALL_V1_MEDIA_TYPE })
      assert.equal(res.status, 200)
      return (await res.arrayBuffer()).byteLength
    }),
  )

  results.push(
    await runBench('adapter', 'frozen 500v 304 Not Modified (install-v1)', 10, 500, async () => {
      const res = await callAdapter('/@bench%2ffrozen-large', {
        accept: INSTALL_V1_MEDIA_TYPE,
        'if-none-match': frozenCorgiEtag,
      })
      assert.equal(res.status, 304)
      return 0
    }),
  )

  results.push(
    await runBench('adapter', 'frozen search 250 pkgs (text=flarehouse, size=20)', 10, 500, async () => {
      const res = await callFrozenSearch('/-/v1/search?text=flarehouse&size=20&from=0')
      assert.equal(res.status, 200)
      return (await res.arrayBuffer()).byteLength
    }),
  )

  return results
}
