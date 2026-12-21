import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import assert from 'node:assert/strict'
import { smokeEnv } from './env'

const { origin, auth, token } = smokeEnv()
const moduleName = 'example.invalid/flarehouse/Fixture' + crypto.randomUUID().replaceAll('-', '')
const escaped = moduleName.replace('F', '!f')
const version = 'v1.2.3'
const mod = 'module ' + moduleName + '\n\ngo 1.19\n'
const info = JSON.stringify({ Version: version, Time: '2025-05-03T12:00:00Z' })
const zip = zipSync({
  [moduleName + '@' + version + '/go.mod']: strToU8(mod),
  [moduleName + '@' + version + '/hello.go']: strToU8('package fixture\nconst Value = 42\n'),
})
const prefix = '/go/' + escaped + '/'
for (const [ext, body] of Object.entries({ mod, info, zip: new Uint8Array(zip) })) {
  const r = await fetch(origin + prefix + '@v/' + version + '.' + ext, {
    method: 'PUT',
    headers: auth,
    body,
    redirect: 'error',
  })
  assert.equal(r.status, 201, await r.text())
}
assert.equal(await (await fetch(origin + prefix + '@v/list', { headers: auth })).text(), version + '\n')
assert.equal(await (await fetch(origin + prefix + '@latest', { headers: auth })).text(), info)

const dir = await mkdtemp(join(tmpdir(), 'flarehouse-go-'))
// Go deliberately withholds netrc credentials over plain HTTP. Terminate Basic auth in a
// test-only loopback relay restricted to the synthetic module. Production uses HTTPS + netrc.
const seen = new Set<string>()
const relay = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname
    if (req.method !== 'GET' || !path.replace(/%21/gi, '!').startsWith(prefix))
      return new Response(null, { status: 404 })
    seen.add(path.split('.').at(-1)!)
    return fetch(origin + path, {
      // Forward the raw representation so Go never sees a gzip header on bytes Bun already decoded.
      headers: { authorization: 'Basic ' + btoa('flarehouse:' + token), 'accept-encoding': 'identity' },
      decompress: false,
      redirect: 'error',
    })
  },
})
try {
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    GOFLAGS: '-modcacherw',
    GOWORK: 'off',
    GOTOOLCHAIN: 'local',
    GOPATH: join(dir, 'gp'),
    GOENV: 'off',
    GOPROXY: 'http://127.0.0.1:' + relay.port + '/go',
    GONOSUMDB: 'example.invalid/flarehouse/*',
    GONOPROXY: 'none',
  }
  await writeFile(
    join(dir, 'go.mod'),
    'module example.invalid/client\n\ngo 1.19\n\nrequire ' + moduleName + ' ' + version + '\n',
  )
  const proc = Bun.spawn(['go', 'mod', 'download', '-json', moduleName + '@' + version], {
    cwd: dir,
    env,
    stderr: 'inherit',
  })
  const output = await new Response(proc.stdout).text()
  assert.equal(await proc.exited, 0, output)
  const result = JSON.parse(output)
  assert.equal(result.Version, version)
  assert.match(result.Sum, /^h1:/)
  assert.equal(await Bun.file(join(result.Dir, 'hello.go')).text(), 'package fixture\nconst Value = 42\n')
  assert.deepEqual(seen, new Set(['mod', 'info', 'zip']))
  console.log('Go native module resolution, archive and module checksum passed (loopback auth relay)')
} finally {
  await relay.stop(true)
  await rm(dir, { recursive: true, force: true })
}
