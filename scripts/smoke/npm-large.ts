import assert from 'node:assert/strict'
import { randomFillSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { smokeEnv, redact } from './env'

const { origin, token, auth } = smokeEnv()
const registry = origin + '/npm/'
const scope = '@flarehouse-large'
const home = await mkdtemp(join(tmpdir(), 'flarehouse-large-'))
const clients = ['npm', 'bun']
const dependencies: Record<string, string> = {}
const payloads = new Map<string, Uint8Array>()
const timings: Array<{ step: string; ms: number }> = []
const rc = join(home, '.npmrc')

async function run(dir: string, client: string, command: string) {
  const step = client + ' ' + command
  const start = performance.now()
  const child = Bun.spawn([client, command, '--registry', registry, '--ignore-scripts'], {
    cwd: dir,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      HOME: home,
      PATH: process.env.PATH ?? '',
      TMPDIR: home,
      npm_config_userconfig: rc,
      npm_config_globalconfig: join(home, 'empty'),
      npm_config_registry: registry,
      npm_config_update_notifier: 'false',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_fetch_retries: '0',
      npm_config_cache: join(dir, '..', 'npm-cache-' + step),
      BUN_INSTALL_CACHE_DIR: join(dir, '..', 'bun-cache-' + step),
      FLAREHOUSE_TOKEN: token,
    },
  })
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (status !== 0) throw new Error(step + ' failed ' + redact(stdout + stderr).slice(-800))
  timings.push({ step, ms: Math.round(performance.now() - start) })
}

async function project(name: string, manifest: object) {
  const dir = join(home, name)
  await mkdir(dir)
  await writeFile(join(dir, 'package.json'), JSON.stringify(manifest))
  const target = '{ url = ' + JSON.stringify(registry) + ', token = "$FLAREHOUSE_TOKEN" }'
  await writeFile(
    join(dir, 'bunfig.toml'),
    '[install]\nregistry = ' + target + '\n[install.scopes]\n"' + scope + '" = ' + target + '\n',
  )
  return dir
}

try {
  await writeFile(join(home, 'empty'), '')
  await writeFile(
    rc,
    [
      'registry=' + registry,
      scope + ':registry=' + registry,
      registry.slice(new URL(registry).protocol.length) + ':_authToken=' + token,
    ].join('\n') + '\n',
    { mode: 0o600 },
  )
  for (const client of clients) {
    const name = scope + '/' + client + '-' + crypto.randomUUID().slice(0, 8)
    const version = '1.0.0'
    const bytes = randomFillSync(new Uint8Array(13 * 1024 * 1024))
    const dir = await project('publisher-' + client, {
      name,
      version,
      description: 'Registry test package. '.repeat(4000),
      files: ['payload.bin'],
      publishConfig: { registry },
    })
    await writeFile(join(dir, 'payload.bin'), bytes)
    await run(dir, client, 'publish')
    const res = await fetch(registry + encodeURIComponent(name) + '/' + version, {
      headers: auth,
      redirect: 'error',
    })
    assert.equal(res.status, 200)
    const info = (await res.json()) as { dist: { tarball: string } }
    assert.equal(new URL(info.dist.tarball).origin, origin)
    const tar = await fetch(info.dist.tarball, { method: 'HEAD', headers: auth, redirect: 'error' })
    assert.equal(tar.status, 200)
    assert.ok(Number(tar.headers.get('content-length')) > 12 * 1024 * 1024)
    const metadata = registry + encodeURIComponent(name)
    const request = (encoding: string, extra: Record<string, string> = {}) =>
      fetch(metadata, {
        redirect: 'error',
        headers: { ...auth, accept: 'application/json', 'accept-encoding': encoding, ...extra },
      })
    const zipped = await request('gzip')
    assert.equal(zipped.status, 200)
    const etag = zipped.headers.get('etag')
    assert.ok(etag)
    const text = await zipped.text()
    assert.ok(text.length > 65536)
    if (process.env.FLAREHOUSE_WORKER_SMOKE === '1')
      assert.equal(zipped.headers.get('content-encoding'), 'gzip')
    const plain = await request('identity')
    assert.equal(plain.headers.get('content-encoding'), null)
    assert.equal(await plain.text(), text)
    assert.equal((await request('gzip', { 'if-none-match': etag })).status, 304)
    const tag = await fetch(registry + '-/package/' + encodeURIComponent(name) + '/dist-tags/preview', {
      method: 'PUT',
      redirect: 'error',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify(version),
    })
    assert.ok(tag.ok, 'Tag update failed ' + tag.status)
    const changed = await request('gzip', { 'if-none-match': etag })
    assert.equal(changed.status, 200)
    assert.notEqual(changed.headers.get('etag'), etag)
    assert.equal(
      ((await changed.json()) as { 'dist-tags': Record<string, string> })['dist-tags'].preview,
      version,
    )
    payloads.set(name, bytes)
    dependencies[name] = version
  }
  for (const client of clients) {
    const dir = await project('client-' + client, {
      name: 'flarehouse-local-only',
      private: true,
      dependencies,
    })
    await run(dir, client, 'install')
    for (const [name, bytes] of payloads) {
      const actual = await readFile(join(dir, 'node_modules', name, 'payload.bin'))
      assert.equal(Buffer.compare(actual, bytes), 0, client + ' returned different package bytes')
    }
  }
  console.table(timings)
} finally {
  await rm(home, { recursive: true, force: true })
}
