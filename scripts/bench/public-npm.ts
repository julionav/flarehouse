// Explicit opt-in only. Public traffic is anonymous GET on the official npm host.
// Writes go exclusively to two disposable loopback registries. No install scripts run.
import assert from 'node:assert/strict'
import { fixtures, order, prepare, upstream, type Site, type Input } from './npm-clients'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomSecret } from '../../src/core/access'
import { startLocal } from '../../src/local'
import { smokeEnv } from '../smoke/env'

const count = Number(process.env.BENCH_PUBLIC_INSTALLS || 8)
if (!Number.isInteger(count) || count < 1 || count > 12) throw new Error('Use 1–12 public install trials')
const reads = Number(process.env.BENCH_PUBLIC_READS || 12)
if (!Number.isInteger(reads) || reads < 1 || reads > 20) throw new Error('Use 1–20 public read trials')
const worker = smokeEnv()
const temp = await mkdtemp(join(tmpdir(), 'flarehouse-public-'))
const owner = randomSecret()
const local = startLocal(join(temp, 'data.sqlite'), owner)
const results = new Map<string, number[]>()
function record(label: string, ms: number) {
  const values = results.get(label) ?? []
  values.push(Number(ms.toFixed(3)))
  results.set(label, values)
}
async function seed(site: Site, input: Input) {
  const { name, version, bytes, manifest } = input
  const url = new URL(site.base + name)
  assert.ok(site.token && url.hostname === '127.0.0.1' && url.protocol === 'http:')
  const res = await fetch(url, {
    method: 'PUT',
    redirect: 'error',
    headers: { authorization: 'Bearer ' + site.token, 'content-type': 'application/json' },
    body: JSON.stringify({
      name,
      versions: { [version]: manifest },
      'dist-tags': { latest: version },
      _attachments: {
        [name + '-' + version + '.tgz']: { data: bytes.toString('base64'), length: bytes.length },
      },
    }),
  })
  if (res.status !== 201)
    throw new Error(
      'Seed ' + name + ' failed on ' + site.key + ' ' + res.status + ' ' + (await res.text()).slice(0, 140),
    )
  await res.arrayBuffer()
}

const network = new Map<string, number>()
async function timedRead(site: Site, pkg: Input, metadata: boolean, measured: boolean) {
  const headers = new Headers()
  if (site.token) headers.set('authorization', 'Bearer ' + site.token)
  const path = metadata ? pkg.name + '/' + pkg.version : pkg.path
  const then = performance.now()
  const response = await fetch(site.base + path, {
    redirect: 'error',
    credentials: 'omit',
    headers,
    signal: AbortSignal.timeout(30000),
  })
  const bytes = Buffer.from(await response.arrayBuffer())
  const ms = performance.now() - then
  assert.equal(response.status, 200, site.key + ' ' + path)
  if (metadata) {
    const data = JSON.parse(bytes.toString())
    assert.equal(data.name, pkg.name)
    assert.equal(data.version, pkg.version)
    assert.equal(data.dist.integrity, pkg.integrity)
    assert.equal(data.dist.tarball, site.base + pkg.path)
  } else assert.equal(Buffer.compare(bytes, pkg.bytes), 0)
  if (!measured) return
  const label = site.key + ' ' + (metadata ? 'version' : 'tarball') + ' ' + pkg.name
  record(label, ms)
  const state = response.headers.get(site.token ? 'x-flarehouse-cache' : 'cf-cache-status') ?? 'unreported'
  const key = site.key + ' ' + (metadata ? 'version' : 'tarball') + ' ' + state
  network.set(key, (network.get(key) ?? 0) + 1)
}

try {
  const tokenResponse = await fetch(local.url + '/api/tokens', {
    method: 'POST',
    redirect: 'error',
    headers: { authorization: 'Bearer ' + owner },
    body: JSON.stringify({
      name: 'Local comparison',
      expiresAt: null,
      grants: [{ format: 'npm', pattern: '*', actions: ['read', 'publish'] }],
    }),
  })
  assert.equal(tokenResponse.status, 201)
  const sites: Site[] = [
    { key: 'npmjs', base: upstream },
    {
      key: 'sqlite',
      base: local.url + '/npm/',
      token: ((await tokenResponse.json()) as { token: string }).token,
    },
    { key: 'workerd', base: worker.origin + '/npm/', token: worker.token },
  ]
  const inputs = await fixtures()
  for (const input of inputs) for (const site of sites) if (site.token) await seed(site, input)
  console.log('Verified npm tarballs against bun.lock and seeded only loopback stores')
  for (const input of inputs) {
    for (let round = 0; round <= reads; round++) {
      for (const site of order(sites, round)) {
        if (input.name === 'fflate') await timedRead(site, input, true, round > 0)
        await timedRead(site, input, false, round > 0)
      }
    }
  }
  for (const client of ['bun', 'npm'] as const) {
    const participants = []
    for (const site of sites) participants.push(await prepare(client, site, inputs, temp, record))
    for (let n = 0; n < count; n++)
      for (const participant of order(participants, n)) await participant.trial()
    console.log('Verified ' + sites.length * count * 2 + ' frozen installs with ' + client)
  }
  const cases = [...results.entries()].map(([label, ms]) => {
    const sorted = [...ms].sort((a, b) => a - b)
    const p = (q: number) => sorted[Math.ceil(q * ms.length) - 1]
    return { label, ms, p50: p(0.5), p95: p(0.95) }
  })
  assert.equal(cases.length, 24)
  const report = {
    date: new Date().toISOString(),
    bun: Bun.version,
    npm: Bun.spawnSync(['npm', '--version'], { cwd: temp, env: { PATH: process.env.PATH, HOME: temp } })
      .stdout.toString()
      .trim(),
    platform: process.platform,
    arch: process.arch,
    reads,
    count,
    network: Object.fromEntries(network),
    inputs: inputs.map(({ name, version, bytes, integrity }) => ({
      name,
      version,
      size: bytes.length,
      integrity,
    })),
    results: cases,
  }
  await mkdir('tmp/results', { recursive: true })
  await Bun.write('tmp/results/public-npm.json', JSON.stringify(report, null, 2) + '\n')
  console.table(cases.map(({ label, p50, p95 }) => ({ label, p50, p95 })))
} finally {
  await local.close()
  await rm(temp, { recursive: true, force: true })
}
