import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomSecret } from '../../src/core/access'
import { startLocal } from '../../src/local'
import { mapBounded } from '../../src/storage/store'
import { smokeEnv } from '../smoke/env'

// A deliberately lowered operator budget keeps this comparable to the original 10 MiB run.
const maxFile = 10 * 1024 * 1024
const count = 1024
const readers = 16
const writers = 32
const remote = process.argv.includes('--worker')
const target = remote ? 'workerd-r2-simulated' : 'bun-sqlite-disk'
const owner = randomSecret()
const dir = remote ? undefined : await mkdtemp(join(tmpdir(), 'flarehouse-scale-'))
const local = dir ? startLocal(join(dir, 'scale.sqlite'), owner, 0, maxFile) : undefined
const origin = local?.url ?? smokeEnv().origin
const item = (i: number) => 'scale/item-' + String(i).padStart(4, '0')
const path = (name: string, version = '1.0.0') =>
  '/generic/' + encodeURIComponent(name) + '/' + version + '/file.bin'
const version = (i: number) => '1.0.' + i
const range = (n: number) => Array.from({ length: n }, (_, i) => i)
const results: Array<Record<string, string | number>> = []
const statuses: Record<string, number> = {}
const cache: Record<string, number> = {}
let retries = 0

async function issue(pattern: string) {
  const res = await fetch(origin + '/api/tokens', {
    method: 'POST',
    redirect: 'error',
    headers: { authorization: 'Bearer ' + owner },
    body: JSON.stringify({
      name: 'Local catalog test',
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      grants: [{ format: 'generic', pattern, actions: pattern === '*' ? ['read', 'publish'] : ['read'] }],
    }),
  })
  assert.equal(res.status, 201)
  return ((await res.json()) as { token: string }).token
}

function report(operation: string, concurrency: number, samplesMs: number[], start: number) {
  const wall = performance.now() - start
  const sorted = [...samplesMs].sort((a, b) => a - b)
  const ms = (n: number) => Number(n.toFixed(3))
  const p = (q: number) => ms(sorted[Math.ceil(q * sorted.length) - 1])
  results.push({
    operation,
    concurrency,
    samples: sorted.length,
    p50: p(0.5),
    p95: p(0.95),
    max: ms(sorted.at(-1)!),
    wallMs: ms(wall),
  })
}
async function measure<T>(operation: string, n: number, concurrency: number, fn: (i: number) => Promise<T>) {
  const timings: number[] = []
  const start = performance.now()
  const output = await mapBounded(
    range(n),
    async (i) => {
      const then = performance.now()
      const result = await fn(i)
      timings.push(performance.now() - then)
      return result
    },
    concurrency,
  )
  report(operation, concurrency, timings, start)
  return output
}

async function request(token: string, url: string, opts: RequestInit = {}, allowed = [200]) {
  const headers = new Headers(opts.headers)
  headers.set('authorization', 'Bearer ' + token)
  const response = await fetch(origin + url, {
    ...opts,
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  })
  const status = response.status
  const state = response.headers.get('x-flarehouse-cache')
  if (state) cache[state] = (cache[state] ?? 0) + 1
  statuses[status] = (statuses[status] ?? 0) + 1
  const bytes = Buffer.from(await response.arrayBuffer())
  assert.ok(allowed.includes(status), `${opts.method ?? 'GET'} ${url} returned ${status}`)
  return { status, bytes, headers: response.headers }
}

try {
  const admin = local ? await issue('*') : smokeEnv().token
  const exact = local ? await issue(item(0)) : process.env.FLAREHOUSE_EXACT_TOKEN
  assert.ok(exact, 'Use the isolated local scale harness')
  const put = (url: string, body: BodyInit, allowed = [201]) =>
    request(admin, url, { method: 'PUT', body }, allowed)
  const names = range(count).map(item)
  await measure('Create distinct packages', count, readers, async (i) => {
    await put(path(names[i]), 'payload-' + i)
  })

  async function page(token: string, cursor = '') {
    const url = '/api/packages?limit=100&cursor=' + encodeURIComponent(cursor)
    const { bytes } = await request(token, url)
    const { packages, cursor: next } = JSON.parse(bytes.toString()) as {
      packages: { name: string }[]
      cursor?: string
    }
    return { names: packages.map((pkg) => pkg.name), next }
  }
  await measure('First 100 packages', 20, 1, async () => {
    const first = await page(admin)
    assert.deepEqual(first.names, names.slice(0, 100))
    assert.ok(first.next)
  })
  await measure('One exact grant', 20, 1, async () => {
    assert.deepEqual(await page(exact), { names: [names[0]], next: undefined })
  })
  await measure('All pages of 1024 packages', 5, 1, async () => {
    const found: string[] = []
    let cursor: string | undefined
    do {
      const result = await page(admin, cursor)
      found.push(...result.names)
      cursor = result.next
      assert.ok(found.length <= count && (!cursor || result.names.length > 0))
    } while (cursor)
    assert.deepEqual(found, names)
  })
  assert.equal((await request(exact, path(names[0]))).bytes.toString(), 'payload-0')
  await request(admin, path(names[1]))
  await request(exact, path(names[1]), {}, [403])
  await request(exact, path(names[0]), { method: 'PUT', body: 'payload-0' }, [403])

  const same = 'stress/versions'
  await measure('Different versions of one package', writers, writers, async (i) => {
    for (let attempt = 0; ; attempt++) {
      const r = await put(path(same, version(i)), 'artifact-' + i, [201, 503])
      if (r.status === 201) return
      const delay = Number(r.headers.get('retry-after'))
      assert.ok(attempt < 3 && delay > 0 && delay <= 5, 'Expected a bounded retry')
      retries++
      await Bun.sleep(delay * 1000 + Math.random() * 100)
    }
  })
  const doc = await request(admin, '/generic/' + encodeURIComponent(same))
  assert.deepEqual(
    (JSON.parse(doc.bytes.toString()).releases as { version: string }[]).map((r) => r.version).sort(),
    range(writers).map(version).sort(),
  )
  await mapBounded(range(writers), async (i) => {
    assert.equal((await request(admin, path(same, version(i)))).bytes.toString(), 'artifact-' + i)
  })
  const conflict = path('stress/race')
  const contestants = await measure(
    'Different bytes at one version',
    writers,
    writers,
    async (i) => (await put(conflict, 'winner-' + i, [201, 409])).status,
  )
  assert.equal(contestants.filter((code) => code === 201).length, 1)
  const winner = 'winner-' + contestants.indexOf(201)
  assert.equal((await request(admin, conflict)).bytes.toString(), winner)
  await measure('Identical publication replay', writers, writers, async () => {
    await put(conflict, winner)
  })

  const large = path('stress/limit')
  const bytes = new Uint8Array(maxFile)
  for (let i = 0; i < maxFile; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536))
  await measure('10 MiB publish', 1, 1, async () => {
    await put(large, bytes)
  })
  const read = async () => assert.equal(Buffer.compare((await request(admin, large)).bytes, bytes), 0)
  await measure('10 MiB first read', 1, 1, read)
  await measure('10 MiB repeat read', 12, 1, read)
  await measure('Last 128 bytes of 10 MiB', 20, 1, async () => {
    const result = await request(admin, large, { headers: { range: 'bytes=-128' } }, [206])
    assert.equal(Buffer.compare(result.bytes, bytes.subarray(-128)), 0)
  })
  await put(path('stress/over-limit'), new Uint8Array(maxFile + 1), [413])
  await request(admin, path('stress/over-limit'), {}, [404])

  const summary = {
    target,
    date: new Date().toISOString(),
    client: Bun.version,
    platform: process.platform,
    arch: process.arch,
    count,
    writers,
    retries,
    statuses,
    cache,
    results,
  }
  await mkdir('tmp/results', { recursive: true })
  await Bun.write('tmp/results/' + target + '-scale.json', JSON.stringify(summary, null, 2) + '\n')
  console.table(results)
  console.log('All assertions passed.', { statuses, retries, cache })
} finally {
  await local?.close()
  if (dir) await rm(dir, { recursive: true, force: true })
}
