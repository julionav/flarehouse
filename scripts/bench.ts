import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { randomSecret } from '../src/core/access'
import { formats } from '../src/contract'
import { startLocal } from '../src/local'
import { fixture } from './bench/fixtures'
import { smokeEnv } from './smoke/env'

function count(key: string, defaultValue: number, max: number) {
  const n = Number(process.env[key] || defaultValue)
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error('Invalid ' + key)
  return n
}
const iterations = count('BENCH_N', 120, 10000)
const publications = count('BENCH_WRITES', 12, 100)
const size = count('BENCH_BYTES', 16384, 4 * 1024 * 1024)
const concurrency = count('BENCH_CONCURRENCY', 8, 128)
if (size * publications > 64 * 1024 * 1024)
  throw new Error('Reduce BENCH_BYTES or BENCH_WRITES. At most 64 MiB of input per format.')
const run = crypto.randomUUID().slice(0, 8)
const owner = randomSecret()
const remote = process.argv.includes('--worker')
const local = remote ? undefined : startLocal(':memory:', owner)
const origin = local?.url ?? smokeEnv().origin
const target = remote ? 'workerd-r2-simulated' : 'bun-sqlite-memory'
const results: Array<Record<string, string | number>> = []
const cache: Record<string, number> = {}
function summarize(
  operation: string,
  n: number,
  samples: number[],
  total: number,
  bytes: number,
  errors: number,
) {
  samples.sort((a, b) => a - b)
  const p = (q: number) => Number((samples[Math.ceil(q * samples.length) - 1] ?? 0).toFixed(3))
  results.push({
    operation,
    concurrency: n,
    samples: samples.length,
    errors,
    p50: p(0.5),
    p95: p(0.95),
    p99: p(0.99),
    opsPerSec: Number(((samples.length * 1000) / total).toFixed(1)),
    bytes,
  })
}
const token = local
  ? (
      (await (
        await fetch(origin + '/api/tokens', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + owner },
          body: JSON.stringify({
            name: 'Benchmark',
            grants: [{ format: '*', pattern: '*', actions: ['read', 'publish', 'manage'] }],
            expiresAt: null,
          }),
        })
      ).json()) as { token: string }
    ).token
  : smokeEnv().token
async function call(path: string, init: RequestInit = {}, status = 200) {
  const headers = new Headers(init.headers)
  if (!headers.has('authorization')) headers.set('authorization', 'Bearer ' + token)
  const response = await fetch(origin + path, {
    ...init,
    redirect: 'error',
    headers,
    signal: AbortSignal.timeout(30000),
  })
  const state = response.headers.get('x-flarehouse-cache')
  if (state) cache[state] = (cache[state] ?? 0) + 1
  const data = new Uint8Array(await response.arrayBuffer())
  if (status ? response.status !== status : !response.ok)
    throw new Error(path + ' ' + response.status + ' ' + new TextDecoder().decode(data.slice(0, 140)))
  return data
}
async function sample(
  operation: string,
  run: () => Promise<Uint8Array>,
  width: number,
  expected?: Uint8Array,
) {
  const times: number[] = []
  const failures: unknown[] = []
  const baseline = expected ?? (await run())
  let started = 0
  const begin = performance.now()
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (started++ < iterations) {
        const start = performance.now()
        try {
          const data = await run()
          const ms = performance.now() - start
          assert.equal(Buffer.compare(data, baseline), 0, 'changed bytes')
          times.push(ms)
        } catch (error) {
          failures.push(error)
        }
      }
    }),
  )
  summarize(operation, width, times, performance.now() - begin, baseline.length, failures.length)
  if (failures.length) throw failures[0]
}
try {
  for (const format of formats) {
    const times: number[] = []
    const fixtures = await Promise.all(
      Array.from({ length: publications }, (_, i) => {
        const bytes = new Uint8Array(size)
        for (let j = 0; j < size; j += 65536) crypto.getRandomValues(bytes.subarray(j, j + 65536))
        return fixture(format, run + i, bytes)
      }),
    )
    for (const f of fixtures) {
      const start = performance.now()
      for (const op of f.uploads)
        await call(
          op.path,
          {
            method: op.method,
            body: op.body,
            headers: op.contentType ? { 'content-type': op.contentType } : {},
          },
          0,
        )
      times.push(performance.now() - start)
    }
    const first = fixtures[0]
    summarize(
      format + ' publish',
      1,
      times,
      times.reduce((a, b) => a + b, 0),
      first.artifact.length,
      0,
    )
    const cold: number[] = []
    for (const f of fixtures) {
      const start = performance.now()
      const bytes = await call(f.download)
      cold.push(performance.now() - start)
      assert.equal(Buffer.compare(bytes, f.artifact), 0, format + ' artifact differs')
    }
    summarize(
      format + ' first download',
      1,
      cold,
      cold.reduce((a, b) => a + b, 0),
      first.artifact.length,
      0,
    )
    for (const width of new Set([1, concurrency])) {
      await sample(format + ' metadata', () => call(first.metadata), width)
      await sample(format + ' download', () => call(first.download), width, first.artifact)
    }
    console.log(format + ' verified')
  }
  const generic = { format: 'generic', name: 'flarehouse' + run + '0' }
  const npm = { format: 'npm', name: '@bench/flarehouse' + run + '0' }
  await call(
    '/generic/' + generic.name + '/2.0.0/guide.txt',
    { method: 'PUT', body: 'Flarehouse client benchmark' },
    201,
  )
  for (const [label, method, params] of [
    ['tools/list', 'tools/list', {}],
    ['registry_info', 'tools/call', { name: 'registry_info', arguments: {} }],
    ['list_packages', 'tools/call', { name: 'list_packages', arguments: { limit: 20 } }],
    ['get_package', 'tools/call', { name: 'get_package', arguments: npm }],
    ['list_versions', 'tools/call', { name: 'list_versions', arguments: generic }],
    ['list_files', 'tools/call', { name: 'list_files', arguments: npm }],
    [
      'read_file',
      'tools/call',
      { name: 'read_file', arguments: { ...generic, version: '2.0.0', file: 'guide.txt' } },
    ],
    ['get_install_instructions', 'tools/call', { name: 'get_install_instructions', arguments: npm }],
    [
      'compare_versions',
      'tools/call',
      { name: 'compare_versions', arguments: { ...generic, fromVersion: '1.0.0', toVersion: '2.0.0' } },
    ],
    [
      'resolve_dependencies',
      'tools/call',
      { name: 'resolve_dependencies', arguments: { dependencies: [generic, npm] } },
    ],
    ['resources/list', 'resources/list', {}],
    ['resources/read', 'resources/read', { uri: 'flarehouse://packages/generic/' + generic.name }],
    ['search', 'tools/call', { name: 'search_packages', arguments: { query: 'flarehouse', limit: 10 } }],
    [
      'integrity',
      'tools/call',
      { name: 'verify_integrity', arguments: { ...generic, version: '1.0.0', verifyContent: true } },
    ],
  ] as const) {
    const rpc = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    const read = () =>
      call('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: rpc,
      })
    const baseline = await read()
    const result = JSON.parse(new TextDecoder().decode(baseline))
    assert(result.result && !result.result.isError, 'MCP ' + label + ' failed')
    await sample('MCP ' + label, read, 1, baseline)
  }
  await sample('console catalog', () => call('/api/packages?limit=100'), 1)
  await sample(
    'console detail',
    () => call('/api/package?format=npm&name=%40bench%2Fflarehouse' + run + '0'),
    1,
  )
  await sample('session', () => call('/api/session'), 1)
  await sample(
    'npm install-v1',
    () =>
      call('/npm/@bench%2fflarehouse' + run + '0', {
        headers: { accept: 'application/vnd.npm.install-v1+json' },
      }),
    1,
  )
  await sample(
    'byte range',
    () => call('/generic/flarehouse' + run + '0/1.0.0/test.bin', { headers: { range: 'bytes=0-127' } }, 206),
    1,
  )
  const blobPath = '/generic/' + generic.name + '/1.0.0/test.bin'
  const head = await fetch(origin + blobPath, {
    method: 'HEAD',
    headers: { authorization: 'Bearer ' + token },
  })
  assert.equal(head.status, 200)
  const etag = head.headers.get('etag')
  assert(etag)
  await sample('artifact HEAD', () => call(blobPath, { method: 'HEAD' }), 1)
  await sample('artifact 304', () => call(blobPath, { headers: { 'if-none-match': etag } }, 304), 1)
  await sample('deployment health', () => call('/healthz'), 1)
  await sample(
    'denied',
    () => call('/generic/missing', { headers: { authorization: 'Bearer invalid' } }, 401),
    1,
  )
  console.table(results)
  await mkdir('tmp/results', { recursive: true })
  if (remote) assert((cache.HIT ?? 0) > 0, 'Expected cache hits during the simulated Worker benchmark')
  const file = 'tmp/results/' + target + '-' + size + '.json'
  await Bun.write(
    file,
    JSON.stringify(
      {
        target,
        date: new Date().toISOString(),
        client: Bun.version,
        platform: process.platform,
        arch: process.arch,
        size,
        iterations,
        publications,
        concurrency,
        cache,
        results,
      },
      null,
      2,
    ) + '\n',
  )
  console.log('Wrote', file)
} finally {
  await local?.close()
}
