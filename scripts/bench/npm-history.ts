// Synthetic, read-only metadata workloads. Seed package histories directly into
// an isolated on-disk database so setup time never dominates the measured reads.
// No artifact bodies are required or served in this benchmark.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PackageInfo, Release } from '../../src/contract'
import { Access, randomSecret } from '../../src/core/access'
import { packageKey } from '../../src/core/catalog'
import { startLocal } from '../../src/local'
import { sqliteStore } from '../../src/storage/sqlite'
import { smokeEnv } from '../smoke/env'

const remote = process.argv.includes('--worker')
const count = 100
const versions = [1, 25, 180, 500, 1000, 2000]
const full = 'application/json'
const brief = 'application/vnd.npm.install-v1+json'
const results = []

function release(name: string, i: number): Release {
  const version = '1.' + Math.floor(i / 10) + '.' + (i % 10)
  const id = name + '@' + version
  const metadata = {
    name,
    version,
    main: './index.js',
    types: './index.d.ts',
    type: 'module',
    license: 'MIT',
    description: 'Sample reusable TypeScript library, revision ' + version,
    keywords: ['example', 'types', 'toolkit'],
    engines: { node: '>=22' },
    dependencies: { '@bench/base': '^1.2.3', '@bench/shared': '^2.3.4', '@bench/data': '~1.1.3' },
    exports: { '.': { types: './index.d.ts', import: './index.js', require: './index.cjs' } },
    dist: {
      integrity: 'sha512-' + createHash('sha512').update(id).digest('base64'),
      shasum: createHash('sha1').update(id).digest('hex'),
      fileCount: 12,
      unpackedSize: 85000,
    },
  }
  return {
    version,
    metadata,
    publisher: 'bench',
    createdAt: new Date(Date.UTC(2020, 0, i + 1)).toISOString(),
    files: [
      {
        name: name.split('/')[1] + '-' + version + '.tgz',
        size: 32000,
        contentType: 'application/octet-stream',
        sha256: createHash('sha256').update(id).digest('hex'),
      },
    ],
  }
}

function fixture(n: number) {
  const name = '@bench/library-' + n
  const releases = Array.from({ length: n }, (_, i) => release(name, i))
  const latest = releases[n - 1]
  const doc: PackageInfo = {
    format: 'npm',
    name,
    releases,
    tags: { latest: latest.version },
    updatedAt: latest.createdAt,
  }
  const text = JSON.stringify(doc)
  const storedBytes = Buffer.byteLength(text)
  assert.ok(storedBytes < 4 * 1024 * 1024)
  return { name, key: packageKey('npm', name), text, storedBytes, latest }
}

if (process.argv.includes('--seed')) {
  await Bun.write(
    Bun.stdout,
    JSON.stringify(
      versions.map((n) => {
        const { key, text } = fixture(n)
        return { key, text }
      }),
    ),
  )
  process.exit(0)
}
const temp = await mkdtemp(join(tmpdir(), 'flarehouse-history-'))
const file = join(temp, 'registry.sqlite')
const owner = randomSecret()
const app = remote ? undefined : startLocal(file, owner)
const db = remote ? undefined : sqliteStore(file)
const access = db ? new Access(db.store, owner) : undefined
try {
  const ticket = await access?.create({
    name: 'HTTP history reads',
    expiresAt: null,
    grants: [{ format: 'npm', pattern: '@bench/*', actions: ['read'] }],
  })
  const token = ticket?.token ?? smokeEnv().token
  const origin = app?.url ?? smokeEnv().origin
  const auth = { authorization: 'Bearer ' + token }
  for (const n of versions) {
    const { key, text, name, storedBytes, latest } = fixture(n)
    const url = origin + '/npm/' + name.replace('/', '%2F')
    if (db) assert.equal(await db.store.put(key, text, null), true)
    for (const [scenario, accept, path] of [
      ['install-v1', brief, ''],
      ['full', full, ''],
      ['latest', full, '/latest'],
      ['unchanged', brief, ''],
    ] as const) {
      const headers = { ...auth, accept }
      const warm = await fetch(url + path, { headers, redirect: 'error' })
      assert.equal(warm.status, 200)
      const etag = warm.headers.get('etag')
      assert.ok(etag)
      const bytes = await warm.arrayBuffer()
      const data = JSON.parse(new TextDecoder().decode(bytes))
      if (path) assert.equal(data.version, latest.version)
      else {
        assert.equal(data['dist-tags'].latest, latest.version)
        assert.equal(Object.keys(data.versions).length, n)
        assert.equal(
          data.versions[latest.version].dist.tarball,
          origin + '/npm/' + name + '/-/' + name.split('/')[1] + '-' + latest.version + '.tgz',
        )
      }
      const conditional = scenario === 'unchanged'
      const init = {
        headers: { ...headers, ...(conditional ? { 'if-none-match': etag } : {}) },
        redirect: 'error',
      } as const
      const times: number[] = []
      for (let i = -10; i < count; i++) {
        const start = performance.now()
        const res = await fetch(url + path, init)
        const body = await res.arrayBuffer()
        const ms = performance.now() - start
        assert.equal(res.status, conditional ? 304 : 200)
        assert.equal(res.headers.get('etag'), etag)
        assert.equal(body.byteLength, conditional ? 0 : bytes.byteLength)
        if (i >= 0) times.push(ms)
      }
      times.sort((a, b) => a - b)
      const p = (percent: number) => Number(times[Math.ceil((count * percent) / 100) - 1].toFixed(4))
      results.push({
        versions: n,
        storedBytes,
        scenario,
        responseBytes: conditional ? 0 : bytes.byteLength,
        p50: p(50),
        p95: p(95),
      })
    }
  }
  if (ticket && access) {
    await access.revoke(ticket.info.id)
    assert.equal((await fetch(origin + '/npm/@bench%2Flibrary-1', { headers: auth })).status, 401)
  }
  const report = {
    date: new Date().toISOString(),
    bun: Bun.version,
    platform: process.platform,
    arch: process.arch,
    target: remote ? 'workerd-r2-simulated' : 'bun-sqlite-disk',
    count,
    results,
  }
  if (remote) await Bun.write('tmp/results/worker-history.json', JSON.stringify(report, null, 2) + '\n')
  if (process.argv.includes('--json')) process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  else console.table(results)
} finally {
  await app?.close()
  db?.close()
  await rm(temp, { recursive: true, force: true })
}
