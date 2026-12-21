import assert from 'node:assert/strict'
import { randomFillSync } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { formats, type Format } from '../../src/contract'
import { randomSecret } from '../../src/core/access'
import { blockSize, uploadBudget, unpackedBudget } from '../../src/core/limits'
import { startLocal } from '../../src/local'
import { smokeEnv } from '../smoke/env'
import { fixture } from './fixtures'

const selected = process.env.BENCH_FORMATS?.split(',') ?? [...formats]
const size = Number(process.env.BENCH_MIB || 20)
assert.ok(Number.isInteger(size) && size >= 11 && size <= 160)
assert.ok(selected.length && selected.every((name) => formats.includes(name as Format)))
const uploadLimit = uploadBudget(process.env.BENCH_UPLOAD_BYTES)
const unpackedLimit = unpackedBudget(process.env.BENCH_UNPACKED_BYTES)
const remote = process.argv.includes('--worker')
const target = remote ? 'workerd-r2-simulated' : 'bun-sqlite-disk'
const owner = randomSecret()
const temp = await mkdtemp(join(tmpdir(), 'flarehouse-blocks-'))
const instance = remote
  ? undefined
  : startLocal(join(temp, 'data.sqlite'), owner, 0, uploadLimit, unpackedLimit)
const origin = instance?.url ?? smokeEnv().origin
const results: Array<Record<string, number | string>> = []
const elapsed = (start: number) => Number((performance.now() - start).toFixed(2))
async function issue() {
  if (!instance) return smokeEnv().token
  const r = await fetch(origin + '/api/tokens', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + owner },
    body: JSON.stringify({
      name: 'Temporary upload measurements',
      expiresAt: null,
      grants: [{ pattern: '*', format: '*', actions: ['read', 'publish'] }],
    }),
  })
  assert.equal(r.status, 201)
  return ((await r.json()) as { token: string }).token
}
try {
  const token = await issue()
  const auth = { authorization: 'Bearer ' + token }
  async function verify(format: Format) {
    const input = randomFillSync(new Uint8Array(size * 1024 * 1024))
    const f = await fixture(format, crypto.randomUUID().slice(0, 8), input)
    assert.ok(f.artifact.length > 10 * 1024 * 1024)
    const npmBody = f.uploads[0].body
    const requestBytes: Record<string, number> =
      format === 'npm' && typeof npmBody === 'string' ? { npmRequestBytes: Buffer.byteLength(npmBody) } : {}
    const start = performance.now()
    for (const item of f.uploads) {
      const r = await fetch(origin + item.path, {
        method: item.method,
        body: item.body,
        headers: { ...auth, ...(item.contentType ? { 'content-type': item.contentType } : {}) },
        redirect: 'error',
      })
      if (!r.ok) throw new Error(format + ' publish ' + r.status + ' ' + (await r.text()).slice(0, 160))
      await r.arrayBuffer()
    }
    const publish = elapsed(start)
    const path = origin + f.download
    async function retrieve(start?: number, end?: number) {
      const t = performance.now()
      const range = start !== undefined
      const r = await fetch(path, {
        headers: { ...auth, ...(range ? { range: `bytes=${start}-${end}` } : {}) },
        redirect: 'error',
      })
      assert.equal(r.status, range ? 206 : 200)
      assert.match(r.headers.get('cache-control') ?? '', /no-store/)
      const bytes = Buffer.from(await r.arrayBuffer())
      const ms = elapsed(t)
      const expected = range ? f.artifact.subarray(start, end! + 1) : f.artifact
      assert.equal(Buffer.compare(bytes, expected), 0, format + ' changed download')
      return ms
    }
    const first = await retrieve()
    const repeat = await retrieve()
    const range = await retrieve(blockSize - 64, blockSize + 63)
    assert.equal((await fetch(path, { redirect: 'error' })).status, 401)
    console.log(format, 'verified', f.artifact.length, 'bytes')
    return { format, bytes: f.artifact.length, ...requestBytes, publish, first, repeat, range }
  }
  for (const name of selected) results.push(await verify(name as Format))
  const report = {
    target,
    date: new Date().toISOString(),
    client: Bun.version,
    inputMiB: size,
    uploadLimit,
    unpackedLimit,
    platform: process.platform,
    arch: process.arch,
    results,
  }
  await mkdir('tmp/results', { recursive: true })
  await Bun.write(
    'tmp/results/' + target + '-large-' + size + '.json',
    JSON.stringify(report, null, 2) + '\n',
  )
  console.table(results)
} finally {
  await instance?.close()
  await rm(temp, { recursive: true, force: true })
}
