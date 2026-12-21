// Compare fresh installs against both HTTPS origins with the same clients and pins.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir, loadavg } from 'node:os'
import { join } from 'node:path'
import { checkGrants, hostedSite } from './npm-checks'
import { fixtureNames, fixtures, prepare, upstream, type Site } from './npm-clients'

const count = Number(process.env.BENCH_HOSTED_ROUNDS || 24)
assert(Number.isSafeInteger(count) && count >= 1 && count <= 32, 'Use 1–32 rounds')
const hosted = hostedSite(process.env.FLAREHOUSE_BENCH_ORIGIN, process.env.FLAREHOUSE_BENCH_TOKEN)
const { origin, token } = hosted
const preferIPv4 = process.env.BENCH_NODE_IPV4_FIRST === '1'
const args = process.argv.slice(2)
assert(
  args.length === 0 || (args.length === 1 && ['--small', '--mixed'].includes(args[0])),
  'Usage: bun run bench:locked [--small|--mixed]',
)
const small = args[0] === '--small'
const mixed = args[0] === '--mixed'
// Check the actual installed client binaries before giving them a mixed registry map.
if (mixed) await import('../verify-routing')
const scoped = mixed ? { publicScope: { prefix: '@esbuild', base: upstream } } : {}
const sites: Site[] = [
  { key: 'npmjs', base: upstream, ...scoped },
  { ...hosted, ...scoped },
]
const start = new Date().toISOString()
const privateInputs = await fixtures(small ? ['semver'] : mixed ? ['semver', 'fflate'] : fixtureNames)
const inputs = mixed
  ? [...privateInputs, ...(await fixtures(['@esbuild/' + process.platform + '-' + process.arch]))]
  : privateInputs
const output = 'tmp/results/locked' + (small ? '-small' : mixed ? '-mixed' : '') + '.json'
assert.equal(inputs.length, small ? 1 : 3)
const dir = await mkdtemp(join(tmpdir(), 'flarehouse-compare-'))
const samples = new Map<string, number[]>()
const load: number[] = []
const npm = Bun.spawnSync(['npm', '--version'], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir } })
  .stdout.toString()
  .trim()

async function check() {
  const request = (path: string, key?: string) =>
    fetch(origin + path, {
      redirect: 'error',
      credentials: 'omit',
      headers: key ? { authorization: 'Bearer ' + key } : {},
      signal: AbortSignal.timeout(30000),
    })
  const r = await request('/api/session', token)
  assert.equal(r.status, 200, 'Registry rejected reader')
  checkGrants(
    (await r.json()) as Parameters<typeof checkGrants>[0],
    fixtureNames.map((name) => ({ name })),
  )
  for (const input of privateInputs) {
    const path = '/npm/' + input.path
    const no = await request(path)
    assert.equal(no.status, 401, 'Archive must be private')
    await no.arrayBuffer()
    const yes = await request(path, token)
    assert.equal(yes.status, 200)
    assert.equal(yes.headers.get('cache-control'), 'private, no-store')
    assert(Buffer.from(await yes.arrayBuffer()).equals(input.bytes), 'Archive mismatch')
  }
}
function summarize() {
  return [...samples.entries()].map(([label, ms]) => {
    const sorted = ms.toSorted((a, b) => a - b)
    const p = (q: number) => sorted[Math.ceil(ms.length * q) - 1]
    return { label, ms, p50: p(0.5), p95: p(0.95) }
  })
}
const node = Bun.spawnSync(['node', '--version'], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir } })
  .stdout.toString()
  .trim()
// Each mode appears once in each position and follows every other mode once per four rounds.
const orders = [
  [0, 1, 3, 2],
  [1, 2, 0, 3],
  [2, 3, 1, 0],
  [3, 0, 2, 1],
]
async function save(completed: string) {
  const report = {
    start,
    finish: new Date().toISOString(),
    completed,
    count,
    bun: Bun.version,
    npm,
    node,
    tuned: {
      bun: 'BUN_CONFIG_CONNECT_ATTEMPT_DELAY_MS=0',
      npm: 'NODE_COMPILE_CACHE (private per client and origin)',
    },
    ...(preferIPv4 ? { nodeNetwork: { dnsResultOrder: 'ipv4first', attemptTimeoutMs: 2000 } } : {}),
    platform: process.platform,
    arch: process.arch,
    orders,
    ...(mixed ? { publicScope: '@esbuild', privatePackages: privateInputs.map((i) => i.name) } : {}),
    load,
    inputs: inputs.map(({ name, version, bytes, integrity }) => ({
      name,
      version,
      size: bytes.length,
      integrity,
    })),
    results: summarize(),
  }
  const text = JSON.stringify(report, null, 2)
  assert(!text.includes(token) && !text.includes(origin))
  await mkdir('tmp/results', { recursive: true })
  await writeFile(output, text + '\n')
}
try {
  await save('starting')
  await check()
  for (const client of ['bun', 'npm'] as const) {
    const participants = []
    for (const site of sites) {
      const runner = await prepare(client, site, inputs, dir, () => {}, preferIPv4)
      for (const tuned of [false, true]) {
        const label = [client, site.key, tuned ? 'tuned' : 'default'].join(' ')
        const ms: number[] = []
        samples.set(label, ms)
        participants.push(async () => ms.push(Number((await runner.cold(tuned)).toFixed(3))))
      }
    }
    for (let i = 0; i < count; i++) {
      load.push(Number(loadavg()[0].toFixed(2)))
      for (const index of orders[i % 4]) await participants[index]()
      if ((i + 1) % 4 === 0 || i + 1 === count) {
        console.log(client + ' verified ' + (i + 1) + ' rounds per mode')
        await save(client)
      }
    }
  }
  for (const site of sites) {
    const files = await readdir(join(dir, 'npm-' + site.key, 'home', 'v8-compile'), { recursive: true })
    assert(files.length > 1, 'This Node version did not populate its compile cache')
  }
  await check()
  assert.equal(samples.size, 8)
  assert([...samples.values()].every((ms) => ms.length === count))
  await save('all')
  console.table(summarize().map(({ label, p50, p95 }) => ({ label, p50, p95 })))
} catch (error) {
  // Preserve earlier rounds and mark the file incomplete if a client fails.
  await save('failed').catch(() => {})
  throw error
} finally {
  await rm(dir, { recursive: true, force: true })
}
