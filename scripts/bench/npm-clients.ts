// Anonymous GETs of lockfile-pinned npm fixtures and isolated package manager runs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { clientFailure, verifySources } from './npm-checks'

export const upstream = 'https://registry.npmjs.org/'
export const fixtureNames = ['semver', 'fflate', 'typescript'] as const

export type Site = {
  key: string
  base: string
  token?: string
  publicScope?: { prefix: string; base: string }
}
export type Input = {
  name: string
  version: string
  path: string
  integrity: string
  bytes: Buffer
  manifest: Record<string, unknown>
}
export type Client = 'bun' | 'npm'

const integrity = (bytes: Uint8Array) => 'sha512-' + createHash('sha512').update(bytes).digest('base64')

export function order<T>(items: T[], i: number) {
  const offset = i % items.length
  return [...items.slice(offset), ...items.slice(0, offset)]
}

async function publicGet(path: string) {
  const url = new URL(path, upstream)
  assert.equal(url.origin, 'https://registry.npmjs.org')
  const r = await fetch(url, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(30000) })
  assert.equal(r.status, 200, 'npm registry returned ' + r.status)
  return r
}
export async function fixtures(names: readonly string[] = fixtureNames) {
  const lock = Bun.JSONC.parse(await Bun.file('bun.lock').text()) as {
    packages: Record<string, [string, string, object, string]>
  }
  const inputs: Input[] = []
  for (const name of names) {
    assert(/^(?:@[a-z0-9-]+\/)?[a-z0-9-]+$/.test(name) && Object.hasOwn(lock.packages, name))
    const [entry, , , sri] = lock.packages[name]
    const version = entry.slice(name.length + 1)
    assert.equal(entry, name + '@' + version)
    assert.match(version, /^\d+\.\d+\.\d+$/)
    assert.match(sri, /^sha512-/)
    const manifest = (await (await publicGet(name + '/' + version)).json()) as Input['manifest'] & {
      dist: { integrity: string; tarball: string }
      dependencies?: object
      optionalDependencies?: object
    }
    assert.equal(manifest.name, name)
    assert.equal(manifest.version, version)
    assert.equal(manifest.dist.integrity, sri)
    assert.deepEqual(Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies }), [])
    const path = name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz'
    assert.equal(manifest.dist.tarball, upstream + path)
    const bytes = Buffer.from(await (await publicGet(path)).arrayBuffer())
    assert.equal(integrity(bytes), sri)
    inputs.push({ name, version, bytes, manifest, path, integrity: sri })
  }
  return inputs
}

export async function prepare(
  client: Client,
  site: Site,
  inputs: Input[],
  temp: string,
  record: (label: string, ms: number) => void,
  preferIPv4 = false,
) {
  const dir = join(temp, client + '-' + site.key)
  const home = join(dir, 'home')
  const modules = join(dir, 'node_modules')
  const cache = join(dir, 'cache')
  const userconfig = join(home, 'userconfig')
  const globalconfig = join(home, 'globalconfig')
  const npm = client === 'npm'
  await mkdir(home, { recursive: true, mode: 0o700 })
  await writeFile(userconfig, '')
  await writeFile(globalconfig, '')
  const dependencies = Object.fromEntries(inputs.map((i) => [i.name, i.version]))
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'isolated-client', private: true, dependencies }),
  )
  const tokenLine = site.token ? '//' + site.base.split('://')[1] + ':_authToken=${FLAREHOUSE_TOKEN}\n' : ''
  const scope = site.publicScope ? site.publicScope.prefix + ':registry=' + site.publicScope.base + '\n' : ''
  await writeFile(join(dir, '.npmrc'), 'registry=' + site.base + '\n' + scope + tokenLine, { mode: 0o600 })
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: temp,
    BUN_INSTALL_CACHE_DIR: cache,
    NPM_CONFIG_CACHE: cache,
    NPM_CONFIG_USERCONFIG: userconfig,
    // Optional on dual-stack hosts where an IPv6 route stalls. Use the same
    // bounded address-selection policy for both origins, only in child npm.
    ...(npm && preferIPv4
      ? { NODE_OPTIONS: '--dns-result-order=ipv4first --network-family-autoselection-attempt-timeout=2000' }
      : {}),
    NPM_CONFIG_GLOBALCONFIG: globalconfig,
    // A private default registry must never receive a public archive request.
    ...(site.publicScope ? { NPM_CONFIG_REPLACE_REGISTRY_HOST: 'never' } : {}),
    NPM_CONFIG_AUDIT: 'false',
    NPM_CONFIG_FETCH_RETRIES: '0',
    NPM_CONFIG_FUND: 'false',
    NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    ...(site.token ? { FLAREHOUSE_TOKEN: site.token } : {}),
  }
  const lock = join(dir, npm ? 'package-lock.json' : 'bun.lock')
  async function run(frozen: boolean, tuned = false) {
    const cmd = npm
      ? ['npm', frozen ? 'ci' : 'install', '--ignore-scripts', '--no-fund', '--no-audit']
      : [process.execPath, 'install', '--ignore-scripts', ...(frozen ? ['--frozen-lockfile'] : [])]
    // Keep the registry, credentials, client, checks and download cache identical.
    // npm 10.9.4 already enables Node's compile cache. Compare the default
    // temporary directory with a separate V8 cache directory for each site.
    const settings = npm
      ? { NODE_COMPILE_CACHE: join(home, 'v8-compile') }
      : { BUN_CONFIG_CONNECT_ATTEMPT_DELAY_MS: '0' }
    const t = performance.now()
    const proc = Bun.spawn(cmd, {
      cwd: dir,
      env: tuned ? { ...env, ...settings } : env,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'pipe',
      timeout: 90000,
    })
    const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
    const elapsed = performance.now() - t
    if (code)
      throw new Error(
        site.key + ' ' + client + ' failed ' + (site.token ? clientFailure(err, code) : err.slice(-220)),
      )
    for (const input of inputs) {
      const manifest = JSON.parse(await readFile(join(modules, input.name, 'package.json'), 'utf8'))
      assert.equal(manifest.name, input.name)
      assert.equal(manifest.version, input.version)
    }
    return elapsed
  }
  async function verifyLock() {
    const original = await readFile(lock, 'utf8')
    if (site.token) assert(!original.includes(site.token), 'Lockfile contained a token')
    const parsed = (npm ? JSON.parse(original) : Bun.JSONC.parse(original)) as {
      packages: Record<string, unknown>
    }
    verifySources(client, site, inputs, parsed.packages)
    return original
  }
  await run(false)
  const original = await verifyLock()
  return {
    site,
    async cold(tuned: boolean) {
      await rm(cache, { recursive: true, force: true })
      await rm(modules, { recursive: true, force: true })
      const elapsed = await run(true, tuned)
      assert((await readFile(lock, 'utf8')) === original, 'Frozen lockfile changed')
      return elapsed
    },
    async resolve() {
      await rm(cache, { recursive: true, force: true })
      await rm(modules, { recursive: true, force: true })
      await rm(lock)
      const elapsed = await run(false)
      await verifyLock()
      record(site.key + ' ' + client + ' resolve', elapsed)
      await writeFile(lock, original)
    },
    async trial() {
      await rm(cache, { recursive: true, force: true })
      await rm(modules, { recursive: true, force: true })
      record(site.key + ' ' + client + ' empty', await run(true))
      await rm(modules, { recursive: true, force: true })
      record(site.key + ' ' + client + ' warm', await run(true))
      assert((await readFile(lock, 'utf8')) === original, 'Frozen lockfile changed')
    },
  }
}
