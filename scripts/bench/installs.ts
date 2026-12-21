// Compare like-for-like frozen installs. No public package or third-party dependencies.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startLocal } from '../../src/local'
import { randomSecret } from '../../src/core/access'
import { createPackageTarball, buildPublishBody } from '../../src/protocols/npm/test-utils'
import { smokeEnv } from '../smoke/env'

const count = Number(process.env.BENCH_INSTALLS || 12)
if (!Number.isInteger(count) || count < 1 || count > 100) throw new Error('BENCH_INSTALLS must be in [1,100]')
const worker = process.argv.includes('--worker')
const target = worker ? 'workerd-r2-simulated' : 'bun-sqlite-memory'
const owner = randomSecret()
const local = worker ? undefined : startLocal(':memory:', owner)
const temp = await mkdtemp(join(tmpdir(), 'flarehouse-installs-'))
const origin = local?.url ?? smokeEnv().origin
const registry = origin + '/npm/'
const results: Array<{
  client: string
  source: string
  cache: string
  ms: number[]
  p50: number
  p95: number
}> = []

async function issue() {
  if (!local) return smokeEnv().token
  const r = await fetch(origin + '/api/tokens', {
    headers: { authorization: 'Bearer ' + owner },
    method: 'POST',
    body: JSON.stringify({
      name: 'Install measurements',
      expiresAt: null,
      grants: [{ format: 'npm', pattern: '@fixture/*', actions: ['read', 'publish'] }],
    }),
  })
  assert.equal(r.status, 201)
  return ((await r.json()) as { token: string }).token
}
const version = '1.0.0'
const fixtures = Array.from({ length: 8 }, (_, i) => ({
  name: '@fixture/module-' + i,
  data: new Uint8Array(randomBytes(16384)),
}))
type Client = 'bun' | 'npm'
type Source = 'vendor' | 'registry'
async function run(client: Client, source: Source, token: string) {
  const dir = join(temp, client + '-' + source)
  const home = join(dir, 'home')
  const cache = join(dir, 'tmp-cache')
  const modules = join(dir, 'node_modules')
  await mkdir(home, { recursive: true, mode: 0o700 })
  const npm = client === 'npm'
  const userconfig = join(home, '.npmrc')
  const globalconfig = join(home, 'global.npmrc')
  await writeFile(globalconfig, '')
  await writeFile(userconfig, '')
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: temp,
    FLAREHOUSE_TOKEN: token,
    BUN_INSTALL_CACHE_DIR: cache,
    NPM_CONFIG_USERCONFIG: userconfig,
    NPM_CONFIG_GLOBALCONFIG: globalconfig,
    NPM_CONFIG_CACHE: cache,
    NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    NPM_CONFIG_FUND: 'false',
    NPM_CONFIG_AUDIT: 'false',
  }
  const dependencies: Record<string, string> = {}
  for (const { name, data } of fixtures) {
    if (source === 'vendor') {
      const path = join(dir, 'vendor', name)
      await mkdir(path, { recursive: true })
      await writeFile(
        join(path, 'package.json'),
        JSON.stringify({ name, version, main: 'index.js' }, null, 2),
      )
      await writeFile(join(path, 'index.js'), 'export const version = "1.0.0"\n')
      await writeFile(join(path, 'test.bin'), data)
      dependencies[name] = 'file:vendor/' + name
    } else dependencies[name] = version
  }
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'test-project', private: true, dependencies }, null, 2),
  )
  await writeFile(
    join(dir, '.npmrc'),
    'registry=' +
      registry +
      '\n@fixture:registry=' +
      registry +
      '\n//' +
      registry.slice(registry.indexOf('://') + 3) +
      ':_authToken=${FLAREHOUSE_TOKEN}\n',
  )
  const lock = join(dir, npm ? 'package-lock.json' : 'bun.lock')
  async function install(frozen: boolean) {
    const command = npm
      ? ['npm', frozen ? 'ci' : 'install', '--no-fund', '--no-audit', '--ignore-scripts']
      : [process.execPath, 'install', '--ignore-scripts', ...(frozen ? ['--frozen-lockfile'] : [])]
    const start = performance.now()
    const child = Bun.spawn(command, { cwd: dir, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    const [code, , stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    const ms = Number((performance.now() - start).toFixed(2))
    if (code !== 0)
      throw new Error(
        client + ' ' + source + ' install failed ' + stderr.replaceAll(token, '[redacted]').slice(-400),
      )
    for (const { name, data } of fixtures) {
      const file = await readFile(join(modules, name, 'test.bin'))
      assert.equal(Buffer.compare(file, data), 0, name + ' integrity failure')
    }
    return ms
  }
  await install(false)
  const initialLock = await readFile(lock, 'utf8')
  assert(!initialLock.includes(token), 'Credential found in lockfile')
  if (source === 'registry')
    assert(initialLock.includes(new URL(origin).host), 'Unexpected registry origin in lock')
  const cold: number[] = [],
    warm: number[] = []
  for (let i = 0; i < count; i++) {
    await rm(cache, { force: true, recursive: true })
    await rm(modules, { force: true, recursive: true })
    cold.push(await install(true))
    await rm(modules, { force: true, recursive: true })
    warm.push(await install(true))
  }
  assert.equal(await readFile(lock, 'utf8'), initialLock, 'Changed frozen lockfile')
  for (const [state, ms] of [
    ['empty', cold],
    ['warm', warm],
  ] as const) {
    const sorted = [...ms].sort((a, b) => a - b)
    results.push({
      client,
      source,
      cache: state,
      ms,
      p50: sorted[Math.ceil(0.5 * count) - 1],
      p95: sorted[Math.ceil(0.95 * count) - 1],
    })
  }
}
try {
  const token = await issue()
  for (const { name, data } of fixtures) {
    const tarball = createPackageTarball(name, version, [{ name: 'package/test.bin', content: data }])
    const { body } = await buildPublishBody({ name, version, tarball })
    const res = await fetch(registry + encodeURIComponent(name), {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      redirect: 'error',
      body: JSON.stringify(body),
    })
    assert.equal(res.status, 201, 'Failed fixture publish')
  }
  for (const client of ['bun', 'npm'] as const)
    for (const source of ['vendor', 'registry'] as const) await run(client, source, token)
  const npmVersion = Bun.spawnSync(['npm', '--version'], {
    cwd: temp,
    env: { PATH: process.env.PATH, HOME: temp },
  })
    .stdout.toString()
    .trim()
  const file = 'tmp/results/' + target + '-installs.json'
  await mkdir('tmp/results', { recursive: true })
  await Bun.write(
    file,
    JSON.stringify(
      {
        target,
        date: new Date().toISOString(),
        bun: Bun.version,
        npm: npmVersion,
        packages: 8,
        bytesPerPackage: 16384,
        iterations: count,
        results,
      },
      null,
      2,
    ) + '\n',
  )
  console.table(results.map(({ client, source, cache, p50, p95 }) => ({ client, source, cache, p50, p95 })))
  console.log('Verified ' + results.length * count + ' frozen installs. Wrote ' + file)
} finally {
  await local?.close()
  await rm(temp, { recursive: true, force: true })
}
