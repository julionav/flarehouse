import { getPlatformProxy, unstable_dev } from 'wrangler'
import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
const owner = randomBytes(32).toString('hex')
// Some Wrangler releases still watch static assets even with watch disabled.
// Isolate production inputs from edits and concurrent Vite builds for the entire run.
await mkdir('tmp/results', { recursive: true })
const snapshot = await mkdtemp('tmp/worker-smoke-')
try {
  for (const entry of ['src', 'dist', 'wrangler.jsonc'])
    await cp(entry, join(snapshot, entry), { recursive: true })
  const history = process.argv[2] === 'npm-history'
  const state = resolve(snapshot, 'state')
  if (history) {
    const { stdout } = await promisify(execFile)('bun', ['scripts/bench/npm-history.ts', '--seed'], {
      maxBuffer: 16 * 1024 * 1024,
    })
    const proxy = await getPlatformProxy({
      configPath: resolve(snapshot, 'wrangler.jsonc'),
      remoteBindings: false,
      envFiles: [],
      persist: { path: join(state, 'v3') },
    })
    try {
      for (const { key, text } of JSON.parse(stdout)) {
        assert.match(key, /^packages\/npm\/@bench\/library-\d+$/)
        await proxy.env.BUCKET.put(key, text)
      }
    } finally {
      await proxy.dispose()
    }
  }
  const server = await unstable_dev(join(snapshot, 'src/worker.ts'), {
    config: join(snapshot, 'wrangler.jsonc'),
    logLevel: 'error',
    ip: '127.0.0.1',
    port: 0,
    local: true,
    envFiles: [],
    persist: history,
    ...(history ? { persistTo: state } : {}),
    vars: {
      ...(process.argv[2] === 'scale' ? { FLAREHOUSE_MAX_UPLOAD_BYTES: String(10 * 1024 * 1024) } : {}),
      ...(process.argv[2] === 'large' && process.env.BENCH_UPLOAD_BYTES
        ? { FLAREHOUSE_MAX_UPLOAD_BYTES: process.env.BENCH_UPLOAD_BYTES }
        : {}),
      ...(process.argv[2] === 'large' && process.env.BENCH_UNPACKED_BYTES
        ? { FLAREHOUSE_MAX_UNPACKED_BYTES: process.env.BENCH_UNPACKED_BYTES }
        : {}),
      FLAREHOUSE_OWNER_TOKEN: owner,
      FLAREHOUSE_CACHE_EPOCH: randomBytes(8).toString('hex'),
    },
    experimental: {
      disableExperimentalWarning: true,
      disableDevRegistry: true,
      forceLocal: true,
      watch: false,
      showInteractiveDevSession: false,
    },
  })
  try {
    const url = 'http://127.0.0.1:' + server.port
    const headers = { authorization: 'Bearer ' + owner }
    const call = (path, opts = {}) => fetch(url + path, { ...opts, redirect: 'error' })
    for (const path of ['/', '/app/', '/self-host.txt', '/healthz']) {
      const r = await call(path)
      assert.equal(r.status, 200, path + ' ' + (await r.text()).slice(0, 120))
    }
    async function grant(format, pattern = '*') {
      const issue = await call('/api/tokens', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: 'Local smoke ' + format,
          grants: [
            {
              format:
                format === 'installs' ? 'npm' : ['bench', 'mcp', 'large'].includes(format) ? '*' : format,
              pattern,
              actions: pattern !== '*' || format === 'mcp' ? ['read'] : ['read', 'publish', 'manage'],
            },
          ],
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
        }),
      })
      if (issue.status !== 201)
        throw new Error(
          'Local token issue failed for ' +
            format +
            ' (' +
            issue.status +
            '): ' +
            (await issue.text()).slice(0, 150),
        )
      return issue.json()
    }
    const benchmark = process.argv
      .slice(2)
      .some((target) => ['bench', 'installs', 'scale', 'public-npm', 'large', 'npm-history'].includes(target))
    if (benchmark && process.argv.length !== 3) throw new Error('Run bench in its own disposable registry')
    const { token, info } = await grant('generic')
    const auth = { authorization: 'Bearer ' + token }
    const path = '/generic/flarehouse/1.0/data'
    const put = async (body) => call(path, { method: 'PUT', headers: auth, body })
    if (!benchmark) {
      assert.equal((await put('test')).status, 201)
      assert.equal((await put('test')).status, 201)
      assert.equal((await put('changed')).status, 409)
      const coldRange = await call(path, { headers: { ...auth, range: 'bytes=1-2' } })
      assert.equal(coldRange.status, 206)
      assert.equal(coldRange.headers.get('x-flarehouse-cache'), 'MISS')
      assert.equal(await coldRange.text(), 'es')
      let hit = false
      for (let i = 0; i < 5 && !hit; i++) {
        const r = await call(path, { headers: auth })
        assert.equal(r.status, 200)
        assert.equal(await r.text(), 'test')
        assert.match(r.headers.get('cache-control'), /no-store/)
        hit = r.headers.get('x-flarehouse-cache') === 'HIT'
      }
      assert.ok(hit, 'Local Cache API did not serve any hits')
      assert.equal((await call(path)).status, 401)
      const range = await call(path, { headers: { ...auth, range: 'bytes=1-2' } })
      assert.equal(range.status, 206)
      assert.equal(await range.text(), 'es')
      assert.equal(range.status, 206)
      assert.equal(range.headers.get('x-flarehouse-cache'), 'HIT')
      assert.equal(range.headers.get('content-range'), 'bytes 1-2/4')
      const suffix = await call(path, { headers: { ...auth, range: 'bytes=-2' } })
      assert.equal(suffix.status, 206)
      assert.equal(suffix.headers.get('content-range'), 'bytes 2-3/4')
      assert.equal(await suffix.text(), 'st')
      const invalid = await call(path, { headers: { ...auth, range: 'bytes=5-7' } })
      assert.equal(invalid.status, 416)
      assert.equal(invalid.headers.get('content-range'), 'bytes */4')
      const full = await call(path, { headers: { ...auth, range: 'bytes=1-3', 'if-range': '"outdated"' } })
      assert.equal(full.status, 200)
      assert.equal(await full.text(), 'test')
      const internal = '/_internal/immutable/generic/flarehouse/1.0/data'
      assert.equal((await call(internal)).status, 404)
      const attempts = await Promise.all(
        ['a', 'b', 'c', 'd'].map((data) =>
          call('/generic/versions/' + data + '/bin', { method: 'PUT', headers: auth, body: data }),
        ),
      )
      assert.deepEqual(
        attempts.map((response) => response.status),
        [201, 201, 201, 201],
      )
      const first = await (await call('/api/packages?limit=1', { headers: auth })).json()
      assert.deepEqual(
        first.packages?.map((p) => p.name),
        ['flarehouse'],
      )
      const next = await (
        await call('/api/packages?limit=1&cursor=' + encodeURIComponent(first.cursor), { headers: auth })
      ).json()
      assert.deepEqual(
        next.packages?.map((p) => p.name),
        ['versions'],
      )
      assert.deepEqual(next.packages[0].releases.map((item) => item.version).sort(), ['a', 'b', 'c', 'd'])
      assert.equal(next.cursor, undefined)
      console.log('Private cache hit, range, concurrent publish and catalog pagination passed.')
    }
    for (const format of process.argv.slice(2)) {
      assert.match(
        format,
        /^(generic|npm|npm-large|npm-history|mcp|cargo|go|nuget|pypi|maven|oci|bench|installs|scale|public-npm|large)$/,
      )
      const ticket = await grant(
        format === 'scale'
          ? 'generic'
          : ['public-npm', 'npm-large', 'npm-history'].includes(format)
            ? 'npm'
            : format,
      )
      const reader = format === 'scale' ? await grant('generic', 'scale/item-0000') : undefined
      const start = performance.now()
      const child = spawn(
        'bun',
        format === 'installs' ||
          format === 'scale' ||
          format === 'public-npm' ||
          format === 'large' ||
          format === 'npm-history'
          ? ['scripts/bench/' + format + '.ts', '--worker']
          : format === 'bench'
            ? ['scripts/bench.ts', '--worker']
            : ['scripts/smoke/' + format + '.ts'],
        {
          env: {
            ...process.env,
            FLAREHOUSE_URL: url,
            FLAREHOUSE_WORKER_SMOKE: '1',
            FLAREHOUSE_TOKEN: ticket.token,
            FLAREHOUSE_EXACT_TOKEN: reader?.token,
            FLAREHOUSE_OWNER_TOKEN: '',
          },
          stdio: 'inherit',
        },
      )
      const [code] = await once(child, 'exit')
      await call('/api/tokens/' + ticket.info.id, { method: 'DELETE', headers })
      if (history) {
        assert.equal(
          (await call('/npm/@bench%2Flibrary-1', { headers: { authorization: 'Bearer ' + ticket.token } }))
            .status,
          401,
        )
      }
      if (reader) {
        assert.equal((await call('/api/tokens/' + reader.info.id, { method: 'DELETE', headers })).status, 200)
        const revoked = await call('/generic/scale%2Fitem-0000/1.0.0/file.bin', {
          headers: { authorization: 'Bearer ' + reader.token },
        })
        assert.equal(revoked.status, 401)
      }
      assert.equal(code, 0, format + ' smoke failed')
      console.log('PASSED', format, Math.round(performance.now() - start) + 'ms')
    }
    assert.equal((await call('/api/tokens/' + info.id, { method: 'DELETE', headers })).status, 200)
    assert.equal((await call(path, { headers: auth })).status, 401)
    console.log('Local Workers runtime passed with simulated R2 and token revocation.')
  } finally {
    await server.stop()
  }
} finally {
  await rm(snapshot, { recursive: true, force: true })
}
