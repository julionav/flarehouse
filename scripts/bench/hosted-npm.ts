// Explicit opt-in. The private origin must contain the exact lockfile fixtures already.
// No credentials for npmjs.org. Never issue, publish, delete or change registry data here.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkGrants, hostedSite } from './npm-checks'
import { fixtures, order, prepare, upstream, type Input, type Site } from './npm-clients'

const args = process.argv.slice(2)
assert(
  args.length === 0 || (args.length === 1 && args[0] === '--reads-only'),
  'Usage: bun run bench:hosted-npm [--reads-only]',
)
const readsOnly = args.length === 1
const count = Number(process.env.BENCH_HOSTED_ROUNDS || 24)
assert(Number.isSafeInteger(count) && count >= 1 && count <= 32, 'Use 1–32 rounds')
const hosted = hostedSite(process.env.FLAREHOUSE_BENCH_ORIGIN, process.env.FLAREHOUSE_BENCH_TOKEN)
const { origin, token } = hosted
const sites: Site[] = [{ key: 'npmjs', base: upstream }, hosted]
const start = new Date().toISOString()
const inputs = await fixtures()
const fflate = inputs.find((i) => i.name === 'fflate')!
const temp = await mkdtemp(join(tmpdir(), 'flarehouse-hosted-'))
const measurements = new Map<string, number[]>()
const network = new Map<string, number>()
const placement = new Map<string, number>()
const bytesPerResponse = new Map<string, number>()
const npm = Bun.spawnSync(['npm', '--version'], { cwd: temp, env: { PATH: process.env.PATH, HOME: temp } })
  .stdout.toString()
  .trim()
function record(label: string, ms: number) {
  const values = measurements.get(label) ?? []
  values.push(Number(ms.toFixed(3)))
  measurements.set(label, values)
}

const request = (url: string, secret?: string) =>
  fetch(url, {
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.timeout(30000),
    headers: secret ? { authorization: 'Bearer ' + secret } : {},
  })
async function checkAccess() {
  const response = await request(origin + '/api/session', token)
  assert.equal(response.status, 200, 'Hosted Flarehouse rejected the benchmark reader')
  checkGrants((await response.json()) as Parameters<typeof checkGrants>[0], inputs)
  const denied = await request(hosted.base + fflate.path)
  assert.equal(denied.status, 401, 'Expected private download')
  await denied.arrayBuffer()
}

async function measure(
  site: Site,
  kind: 'health' | 'ping' | 'version' | 'tarball',
  measured: boolean,
  pkg: Input = fflate,
) {
  const url =
    kind === 'health'
      ? origin + '/healthz'
      : site.base +
        (kind === 'ping' ? '-/ping' : kind === 'version' ? pkg.name + '/' + pkg.version : pkg.path)
  const label = [site.key, kind, ...(kind === 'version' || kind === 'tarball' ? [pkg.name] : [])].join(' ')
  const then = performance.now()
  const r = await request(url, kind === 'health' ? undefined : site.token)
  const headersTime = performance.now() - then
  const bytes = Buffer.from(await r.arrayBuffer())
  const elapsed = performance.now() - then
  assert.equal(r.status, 200, label + ' HTTP ' + r.status)
  if (site.token) assert(r.headers.get('cache-control')?.includes('no-store'), 'Private cache policy missing')
  if (kind === 'tarball') assert.equal(Buffer.compare(bytes, pkg.bytes), 0, 'Tarball bytes differ')
  if (kind === 'version') {
    const data = JSON.parse(bytes.toString())
    assert(
      data.name === pkg.name &&
        data.version === pkg.version &&
        data.dist?.integrity === pkg.integrity &&
        data.dist?.tarball === site.base + pkg.path,
      'Mismatched version or archive location',
    )
  }
  if (kind === 'health') assert(JSON.parse(bytes.toString()).ok === true)
  if (!measured) return
  const ray = r.headers.get('cf-ray')?.split('-').at(-1)
  const edge = ray && /^[A-Z]{3}$/.test(ray) ? ray : 'unknown'
  if (site.token) {
    const observed = r.headers.get('cf-placement')
    const location = observed && /^(?:remote|local)-[A-Z]{3}$/.test(observed) ? observed : 'unreported'
    placement.set(location, (placement.get(location) ?? 0) + 1)
  }
  const header = r.headers.get(site.token ? 'x-flarehouse-cache' : 'cf-cache-status')
  const state = header && /^[A-Z_-]{2,16}$/.test(header) ? header : 'unreported'
  const key = [label, edge, state].join(' ')
  network.set(key, (network.get(key) ?? 0) + 1)
  bytesPerResponse.set(label, bytes.byteLength)
  record(label + ' headers', headersTime)
  record(label, elapsed)
}

function summarize() {
  return [...measurements.entries()].map(([label, ms]) => {
    const sorted = ms.toSorted((a, b) => a - b)
    const p = (q: number) => sorted[Math.ceil(ms.length * q) - 1]
    return { label, ms, p50: p(0.5), p95: p(0.95) }
  })
}

async function save(completed: string) {
  const report = {
    start,
    finish: new Date().toISOString(),
    completed,
    scope: readsOnly ? 'reads' : 'full',
    count,
    bun: Bun.version,
    npm,
    platform: process.platform,
    arch: process.arch,
    inputs: inputs.map(({ name, version, bytes, integrity }) => ({
      name,
      version,
      size: bytes.length,
      integrity,
    })),
    network: Object.fromEntries(network),
    placement: Object.fromEntries(placement),
    decodedBytes: Object.fromEntries(bytesPerResponse),
    results: summarize(),
  }
  await mkdir('tmp/results', { recursive: true })
  const text = JSON.stringify(report, null, 2)
  assert(!text.includes(token) && !text.includes(origin))
  await writeFile(readsOnly ? 'tmp/results/hosted-reads.json' : 'tmp/results/hosted-npm.json', text + '\n')
}

try {
  await checkAccess()
  for (let i = -1; i < count; i++) {
    const timed = i >= 0
    await measure(hosted, 'health', timed)
    await measure(hosted, 'ping', timed)
    const pair = order(sites, i + 1)
    for (const site of pair) await measure(site, 'version', timed)
    for (const pkg of inputs) for (const site of pair) await measure(site, 'tarball', timed, pkg)
    if (i === -1) console.log('Verified grants, locations, integrity and identical archive bytes over HTTPS')
  }
  await save('reads')
  console.log('Completed ' + count + ' paired rounds of HTTP reads')
  if (!readsOnly)
    for (const client of ['bun', 'npm'] as const) {
      const participants = []
      for (const site of sites) participants.push(await prepare(client, site, inputs, temp, record))
      for (let i = 0; i < count; i++) {
        for (const p of order(participants, i)) {
          await p.trial()
          await p.resolve()
        }
        if ((i + 1) % 6 === 0) console.log(client + ' verified ' + (i + 1) + ' pairs per install mode')
      }
      await save(client)
    }
  await checkAccess()
  assert.equal(measurements.size, readsOnly ? 20 : 32)
  assert([...measurements.values()].every((ms) => ms.length === count))
  await save('all')
  console.table(summarize().map(({ label, p50, p95 }) => ({ label, p50, p95 })))
} finally {
  await rm(temp, { force: true, recursive: true })
}
