// Focused, reproducible benchmark for Flarehouse npm read paths (adapter + localhost HTTP).
// Uses temporary in-memory/localhost state only; no external network or persistent mutations.
import assert from 'node:assert/strict'
import { randomSecret } from '../../src/core/access.ts'
import { startLocal } from '../../src/local.ts'
import { INSTALL_V1_MEDIA_TYPE } from '../../src/protocols/npm/packument.ts'
import { buildPublishBody, createPackageTarball } from '../../src/protocols/npm/test-utils.ts'
import { runBench, type BenchResult } from './npm-fixture.ts'
import { runAdapterBenchmarks } from './npm-adapter.ts'

async function runHttpBenchmarks(): Promise<BenchResult[]> {
  const owner = randomSecret()
  const local = startLocal(':memory:', owner)
  const origin = local.url
  const results: BenchResult[] = []

  try {
    const tokRes = await fetch(`${origin}/api/tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${owner}` },
      body: JSON.stringify({
        name: 'npm-read-bench',
        grants: [{ format: 'npm', pattern: '@bench/*', actions: ['read', 'publish', 'manage'] }],
        expiresAt: null,
      }),
    })
    assert.equal(tokRes.status, 201)
    const { token } = (await tokRes.json()) as { token: string }
    const auth = { authorization: `Bearer ${token}` }

    // Seed 96 packages (exceeds old 64-entry LRU) with 1 version each
    for (let i = 0; i < 96; i++) {
      const name = `@bench/http-${String(i).padStart(3, '0')}`
      const tarball = createPackageTarball(name, '1.0.0')
      const { body } = await buildPublishBody({
        name,
        version: '1.0.0',
        tarball,
        manifestExtra: {
          description: `HTTP benchmark package ${i} for flarehouse`,
          keywords: ['flarehouse', 'http', `g${i % 4}`],
          dependencies: { '@bench/core': '^1.0.0' },
          readme: `# ${name}\n` + 'Bench readme text.\n'.repeat(100),
        },
      })
      const r = await fetch(`${origin}/npm/${name.replace('/', '%2f')}`, {
        method: 'PUT',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      assert.equal(r.status, 201)
    }

    // Seed a 180-version package with realistic metadata (~240 KiB stored, >512 KiB full packument if readme is large)
    const bigName = '@bench/http-big'
    const bigReadme = `# ${bigName}\n` + 'Detailed package documentation for HTTP benchmark.\n'.repeat(8000) // ~400 KiB
    for (let v = 0; v < 180; v++) {
      const version = `1.${Math.floor(v / 20)}.${v % 20}`
      const tarball = createPackageTarball(bigName, version)
      const { body } = await buildPublishBody({
        name: bigName,
        version,
        tarball,
        manifestExtra: {
          description: `Multi-version HTTP package ${version}`,
          keywords: ['flarehouse', 'multi'],
          dependencies: { 'dep-a': '^1.0.0', 'dep-b': '^2.0.0', 'dep-c': '^3.0.0' },
          devDependencies: { typescript: '^5.9.0', vitest: '^5.1.0' },
          exports: { '.': { import: './dist/index.js', types: './dist/index.d.ts' } },
          readme: v === 179 ? bigReadme : '',
          readmeFilename: 'README.md',
        },
      })
      const r = await fetch(`${origin}/npm/${bigName.replace('/', '%2f')}`, {
        method: 'PUT',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      assert.equal(r.status, 201)
    }

    // Verify unauthorized token is still rejected with 403 even on warm cache
    const deniedTokRes = await fetch(`${origin}/api/tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${owner}` },
      body: JSON.stringify({
        name: 'other-only',
        grants: [{ format: 'npm', pattern: '@other/*', actions: ['read'] }],
        expiresAt: null,
      }),
    })
    const { token: deniedToken } = (await deniedTokRes.json()) as { token: string }

    const warmCheck = await fetch(`${origin}/npm/${bigName.replace('/', '%2f')}`, {
      headers: { ...auth, accept: 'application/json' },
    })
    assert.equal(warmCheck.status, 200)
    const bigFullEtag = warmCheck.headers.get('etag')!
    await warmCheck.arrayBuffer()

    const deniedRes = await fetch(`${origin}/npm/${bigName.replace('/', '%2f')}`, {
      headers: { authorization: `Bearer ${deniedToken}`, accept: 'application/json' },
    })
    assert.equal(deniedRes.status, 403)

    // HTTP 1: 180v full packument (>512 KiB due to 400 KiB README + 180 versions)
    results.push(
      await runBench('http', 'GET 180v full packument (>512KB)', 5, 60, async () => {
        const r = await fetch(`${origin}/npm/${bigName.replace('/', '%2f')}`, {
          headers: { ...auth, accept: 'application/json' },
        })
        assert.equal(r.status, 200)
        return (await r.arrayBuffer()).byteLength
      }),
    )

    // HTTP 2: 180v install-v1 packument
    results.push(
      await runBench('http', 'GET 180v install-v1 packument', 5, 60, async () => {
        const r = await fetch(`${origin}/npm/${bigName.replace('/', '%2f')}`, {
          headers: { ...auth, accept: INSTALL_V1_MEDIA_TYPE },
        })
        assert.equal(r.status, 200)
        return (await r.arrayBuffer()).byteLength
      }),
    )

    // HTTP 3: 180v single version /latest (400 KiB README)
    results.push(
      await runBench('http', 'GET 180v /latest (400KB readme)', 5, 60, async () => {
        const r = await fetch(`${origin}/npm/${bigName.replace('/', '%2f')}/latest`, {
          headers: auth,
        })
        assert.equal(r.status, 200)
        return (await r.arrayBuffer()).byteLength
      }),
    )

    // HTTP 4: 96-pkg workspace round-robin (install-v1)
    results.push(
      await runBench('http', 'GET 96-pkg workspace install-v1', 20, 192, async (i) => {
        const name = `@bench/http-${String(i % 96).padStart(3, '0')}`
        const r = await fetch(`${origin}/npm/${name.replace('/', '%2f')}`, {
          headers: { ...auth, accept: INSTALL_V1_MEDIA_TYPE },
        })
        assert.equal(r.status, 200)
        return (await r.arrayBuffer()).byteLength
      }),
    )

    // HTTP 5: Search across 97 packages
    results.push(
      await runBench('http', 'GET /-/v1/search (97 pkgs, size=20)', 5, 40, async () => {
        const r = await fetch(`${origin}/npm/-/v1/search?text=flarehouse&size=20`, {
          headers: auth,
        })
        assert.equal(r.status, 200)
        return (await r.arrayBuffer()).byteLength
      }),
    )

    // HTTP 6: Conditional 304 Not Modified on 180v full packument
    results.push(
      await runBench('http', 'GET 180v full 304 Not Modified', 5, 60, async () => {
        const r = await fetch(`${origin}/npm/${bigName.replace('/', '%2f')}`, {
          headers: { ...auth, accept: 'application/json', 'if-none-match': bigFullEtag },
        })
        assert.equal(r.status, 304)
        return 0
      }),
    )
  } finally {
    await local.close()
  }

  return results
}

const adapter = await runAdapterBenchmarks()
const http = await runHttpBenchmarks()
const all = [...adapter, ...http]

if (process.argv.includes('--json')) {
  process.stdout.write(
    `${JSON.stringify({ bun: Bun.version, platform: process.platform, arch: process.arch, results: all }, null, 2)}\n`,
  )
} else {
  console.table(all)
}
