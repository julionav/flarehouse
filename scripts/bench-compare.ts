import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer as createNetServer } from 'node:net'
import { randomSecret } from '../src/core/access'
import { formats } from '../src/contract'
import { fixture } from './bench/fixtures'

function parseArg(flag: string, fallback?: string): string {
  const idx = process.argv.indexOf(flag)
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1]
  if (fallback !== undefined) return fallback
  throw new Error(`Missing required flag: ${flag}`)
}

function count(key: string, defaultValue: number, max: number) {
  const n = Number(process.env[key] || defaultValue)
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error('Invalid ' + key)
  return n
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function readRssKb(pid: number): Promise<number> {
  const proc = Bun.spawn(['ps', '-o', 'rss=', '-p', String(pid)], { stdout: 'pipe', stderr: 'ignore' })
  const out = (await new Response(proc.stdout).text()).trim()
  await proc.exited
  const kb = Number(out)
  return Number.isFinite(kb) ? kb : 0
}

async function spawnServer(cmd: string[], port: number, dataDir: string, ownerKey: string) {
  const startedAt = performance.now()
  const proc = Bun.spawn(cmd, {
    env: {
      ...process.env,
      PORT: String(port),
      FLAREHOUSE_DATA_DIR: dataDir,
      FLAREHOUSE_OWNER_TOKEN: ownerKey,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const origin = `http://127.0.0.1:${port}`
  const deadline = performance.now() + 15_000
  while (performance.now() < deadline) {
    try {
      const res = await fetch(origin + '/healthz', { signal: AbortSignal.timeout(500) })
      if (res.status === 200) {
        const startupMs = performance.now() - startedAt
        return { proc, origin, startupMs }
      }
    } catch {
      // retry until ready
    }
    if (proc.exitCode !== null) {
      const errOut = await new Response(proc.stderr).text()
      const stdOut = await new Response(proc.stdout).text()
      throw new Error(`Server exited early (${proc.exitCode}): ${errOut || stdOut}`)
    }
    await Bun.sleep(5)
  }
  proc.kill('SIGKILL')
  throw new Error('Server failed to become ready within 15s')
}

async function stopServer(proc: Bun.Subprocess) {
  try {
    proc.kill('SIGTERM')
  } catch {
    // already exited
  }
  const timer = setTimeout(() => {
    try {
      proc.kill('SIGKILL')
    } catch {
      // ignore
    }
  }, 2000)
  await proc.exited
  clearTimeout(timer)
}

const label = parseArg('--label', 'bun-ts')
const cmdRaw = parseArg('--cmd', 'bun src/local.ts')
const cmd = cmdRaw.split(' ').filter(Boolean)
const binaryPath = process.argv.includes('--binary') ? parseArg('--binary') : undefined
const outFile = parseArg('--out', `tmp/results/compare-${label}.json`)

const iterations = count('BENCH_N', 120, 10000)
const publications = count('BENCH_WRITES', 12, 100)
const size = count('BENCH_BYTES', 16384, 4 * 1024 * 1024)
const concurrency = count('BENCH_CONCURRENCY', 8, 128)
const startupTrials = count('BENCH_STARTUPS', 5, 20)

const runId = crypto.randomUUID().slice(0, 8)
const owner = randomSecret()

// 1. Cold startup benchmark
const startupSamples: number[] = []
for (let i = 0; i < startupTrials; i++) {
  const dir = await mkdtemp(join(tmpdir(), `fh-start-${label}-`))
  const port = await freePort()
  const srv = await spawnServer(cmd, port, dir, owner)
  startupSamples.push(Number(srv.startupMs.toFixed(3)))
  await stopServer(srv.proc)
  await rm(dir, { recursive: true, force: true })
}
startupSamples.sort((a, b) => a - b)
const startupP50 = startupSamples[Math.floor(startupSamples.length / 2)]
const startupMin = startupSamples[0]
const startupMax = startupSamples[startupSamples.length - 1]

let binaryBytes: number | null = null
if (binaryPath) {
  binaryBytes = (await stat(binaryPath)).size
}

// 2. Main workload benchmark
const dataDir = await mkdtemp(join(tmpdir(), `fh-bench-${label}-`))
const port = await freePort()
const srv = await spawnServer(cmd, port, dataDir, owner)
const origin = srv.origin

const rssIdleKb = await readRssKb(srv.proc.pid)

type BenchRow = {
  operation: string
  concurrency: number
  samples: number
  errors: number
  p50: number
  p95: number
  p99: number
  opsPerSec: number
  bytes: number
}
const results: BenchRow[] = []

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
    opsPerSec: Number(((samples.length * 1000) / Math.max(total, 0.001)).toFixed(1)),
    bytes,
  })
}

async function rawCall(path: string, init: RequestInit = {}, expectedStatus = 200) {
  const response = await fetch(origin + path, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  })
  const data = new Uint8Array(await response.arrayBuffer())
  if (expectedStatus ? response.status !== expectedStatus : !response.ok) {
    throw new Error(`${path} ${response.status} ${new TextDecoder().decode(data.slice(0, 200))}`)
  }
  return { response, data }
}

try {
  // Create full-access benchmark token
  const tokenResp = await rawCall(
    '/api/tokens',
    {
      method: 'POST',
      headers: { authorization: 'Bearer ' + owner, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Benchmark',
        grants: [{ format: '*', pattern: '*', actions: ['read', 'publish', 'manage'] }],
        expiresAt: null,
      }),
    },
    201,
  )
  const token = (JSON.parse(new TextDecoder().decode(tokenResp.data)) as { token: string }).token

  // Create narrow-scoped token for 403 permission check benchmark
  const scopedResp = await rawCall(
    '/api/tokens',
    {
      method: 'POST',
      headers: { authorization: 'Bearer ' + owner, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Scoped',
        grants: [{ format: 'generic', pattern: 'allowed-only', actions: ['read'] }],
        expiresAt: null,
      }),
    },
    201,
  )
  const scopedToken = (JSON.parse(new TextDecoder().decode(scopedResp.data)) as { token: string }).token

  async function call(path: string, init: RequestInit = {}, status = 200) {
    const headers = new Headers(init.headers)
    if (!headers.has('authorization')) headers.set('authorization', 'Bearer ' + token)
    const { data } = await rawCall(path, { ...init, headers }, status)
    return data
  }

  async function sample(
    operation: string,
    fn: () => Promise<Uint8Array>,
    width: number,
    expected?: Uint8Array,
    checkBytes = true,
  ) {
    const times: number[] = []
    const failures: unknown[] = []
    const baseline = expected ?? (await fn())
    let started = 0
    const begin = performance.now()
    await Promise.all(
      Array.from({ length: width }, async () => {
        while (started++ < iterations) {
          const start = performance.now()
          try {
            const data = await fn()
            const ms = performance.now() - start
            if (checkBytes) assert.equal(Buffer.compare(data, baseline), 0, `${operation}: changed bytes`)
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

  // All 8 protocol formats
  for (const format of formats) {
    const times: number[] = []
    const fixtures = await Promise.all(
      Array.from({ length: publications }, (_, i) => {
        const bytes = new Uint8Array(size)
        for (let j = 0; j < size; j += 65536) crypto.getRandomValues(bytes.subarray(j, j + 65536))
        return fixture(format, runId + i, bytes)
      }),
    )
    for (const f of fixtures) {
      const start = performance.now()
      for (const op of f.uploads) {
        await call(
          op.path,
          {
            method: op.method,
            body: op.body,
            headers: op.contentType ? { 'content-type': op.contentType } : {},
          },
          0,
        )
      }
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
    console.log(`[${label}] ${format} verified`)
  }

  const generic = { format: 'generic', name: 'flarehouse' + runId + '0' }
  const npm = { format: 'npm', name: '@bench/flarehouse' + runId + '0' }
  await call(
    '/generic/' + generic.name + '/2.0.0/guide.txt',
    { method: 'PUT', body: 'Flarehouse client benchmark' },
    201,
  )

  // Tag / untag & Yank / restore cycles
  {
    const tagTimes: number[] = []
    const tagBegin = performance.now()
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now()
      await call(
        '/api/release',
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            format: 'npm',
            name: npm.name,
            version: '1.0.0',
            action: 'tag',
            tag: 'canary',
            previous: null,
          }),
        },
        200,
      )
      await call(
        '/api/release',
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            format: 'npm',
            name: npm.name,
            version: '1.0.0',
            action: 'untag',
            tag: 'canary',
            previous: '1.0.0',
          }),
        },
        200,
      )
      tagTimes.push(performance.now() - t0)
    }
    summarize('tag + untag cycle', 1, tagTimes, performance.now() - tagBegin, 0, 0)

    const yankTimes: number[] = []
    const yankBegin = performance.now()
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now()
      await call(
        '/api/release',
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            format: 'generic',
            name: generic.name,
            version: '1.0.0',
            action: 'yank',
          }),
        },
        200,
      )
      await call(
        '/api/release',
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            format: 'generic',
            name: generic.name,
            version: '1.0.0',
            action: 'restore',
          }),
        },
        200,
      )
      yankTimes.push(performance.now() - t0)
    }
    summarize('yank + restore cycle', 1, yankTimes, performance.now() - yankBegin, 0, 0)
  }

  // MCP JSON-RPC workloads
  for (const [opLabel, method, params] of [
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
    assert(result.result && !result.result.isError, 'MCP ' + opLabel + ' failed')
    await sample('MCP ' + opLabel, read, 1, baseline)
  }

  // Console API & auth
  await sample('console catalog', () => call('/api/packages?limit=100'), 1)
  await sample(
    'console detail',
    () => call('/api/package?format=npm&name=%40bench%2Fflarehouse' + runId + '0'),
    1,
  )
  await sample('session (token auth)', () => call('/api/session'), 1)
  await sample(
    'console tokens list',
    () => call('/api/tokens', { headers: { authorization: 'Bearer ' + owner } }),
    1,
  )
  await sample(
    'npm install-v1',
    () =>
      call('/npm/@bench%2fflarehouse' + runId + '0', {
        headers: { accept: 'application/vnd.npm.install-v1+json' },
      }),
    1,
  )
  await sample(
    'byte range',
    () =>
      call('/generic/flarehouse' + runId + '0/1.0.0/test.bin', { headers: { range: 'bytes=0-127' } }, 206),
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
    'auth denied (401)',
    () => call('/generic/missing', { headers: { authorization: 'Bearer invalid' } }, 401),
    1,
  )
  await sample(
    'auth forbidden (403)',
    () => call('/generic/' + generic.name, { headers: { authorization: 'Bearer ' + scopedToken } }, 403),
    1,
  )

  const rssPostLoadKb = await readRssKb(srv.proc.pid)

  const summary = {
    label,
    command: cmdRaw,
    date: new Date().toISOString(),
    client: 'bun ' + Bun.version,
    platform: process.platform,
    arch: process.arch,
    size,
    iterations,
    publications,
    concurrency,
    startupMs: {
      trials: startupSamples,
      min: startupMin,
      p50: startupP50,
      max: startupMax,
    },
    memoryMiB: {
      idle: Number((rssIdleKb / 1024).toFixed(2)),
      postLoad: Number((rssPostLoadKb / 1024).toFixed(2)),
    },
    binaryBytes,
    results,
  }

  console.log(`\n=== Summary (${label}) ===`)
  console.log(
    `Startup p50: ${startupP50} ms (min ${startupMin}, max ${startupMax}) | RSS idle: ${summary.memoryMiB.idle} MiB | RSS post-load: ${summary.memoryMiB.postLoad} MiB` +
      (binaryBytes !== null ? ` | Binary: ${(binaryBytes / (1024 * 1024)).toFixed(2)} MiB` : ''),
  )
  console.table(results)

  await mkdir(join(outFile, '..'), { recursive: true })
  await Bun.write(outFile, JSON.stringify(summary, null, 2) + '\n')
  console.log('Wrote', outFile)
} finally {
  await stopServer(srv.proc)
  await rm(dataDir, { recursive: true, force: true })
}
