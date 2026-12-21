// Exercise the persistent backend, using a temporary owner key and isolated database.
import assert from 'node:assert/strict'
import { randomFillSync } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startLocal } from '../src/local'
import { randomSecret } from '../src/core/access'
import { setup, cloudflareSetup } from './setup'

const temp = await mkdtemp(join(tmpdir(), 'flarehouse-restart-'))
const data = join(temp, 'data')
const db = join(data, 'registry.sqlite')
let instance: ReturnType<typeof startLocal> | undefined
async function start(key: string) {
  await instance?.close()
  instance = startLocal(db, key)
  return instance.url
}
try {
  const keyPath = await setup(data)
  const owner = (await readFile(keyPath, 'utf8')).trim()
  assert(
    (await readFile(await setup(data), 'utf8')).trim() === owner,
    'Running setup twice must retain the local key',
  )
  const names = await cloudflareSetup(data)
  assert.deepEqual(names, await cloudflareSetup(data))
  const production = (await Bun.file(join(data, 'cloudflare-secrets.json')).json()).FLAREHOUSE_OWNER_TOKEN
  assert(owner !== production, 'Local and production secrets must differ')
  let origin = await start(owner)
  const auth = (key: string) => ({ authorization: 'Bearer ' + key })
  const call = (path: string, init: RequestInit = {}) => fetch(origin + path, { ...init, redirect: 'error' })
  const login = async (token: string) => {
    const response = await call('/api/session', {
      method: 'POST',
      headers: { origin, 'x-flarehouse-client': 'web' },
      body: JSON.stringify({ token }),
    })
    assert.equal(response.status, 200)
    const cookie = response.headers.get('set-cookie')!.split(';')[0]
    assert(!cookie.includes(token))
    return cookie
  }
  const session = (cookie: string) => call('/api/session', { headers: { cookie } })
  const path = '/generic/one/1.0.0/readme.txt'
  for (const name of ['one', 'two']) {
    const result = await call('/generic/' + name + '/1.0.0/readme.txt', {
      method: 'PUT',
      headers: auth(owner),
      body: 'Package ' + name,
    })
    assert.equal(result.status, 201)
  }
  const bigPath = '/generic/one/1.0.0/large.bin'
  const big = randomFillSync(Buffer.alloc(17 * 1024 * 1024))
  assert.equal((await call(bigPath, { method: 'PUT', headers: auth(owner), body: big })).status, 201)
  const create = await call('/api/tokens', {
    method: 'POST',
    headers: auth(owner),
    body: JSON.stringify({
      name: 'reader',
      expiresAt: null,
      grants: [{ format: 'generic', pattern: 'one', actions: ['read'] }],
    }),
  })
  assert.equal(create.status, 201)
  const { token, info } = (await create.json()) as { token: string; info: { id: string } }
  const ownerSession = await login(owner)
  const readerSession = await login(token)
  origin = await start(owner)
  assert.equal(await (await call(path, { headers: auth(token) })).text(), 'Package one')
  const restored = await call(bigPath, { headers: auth(token) })
  assert.equal(restored.status, 200)
  assert.equal(Buffer.compare(Buffer.from(await restored.arrayBuffer()), big), 0)
  assert.equal((await session(ownerSession)).status, 200)
  assert.equal((await session(readerSession)).status, 200)
  const rotated = randomSecret()
  origin = await start(rotated)
  assert.equal((await call(path, { headers: auth(owner) })).status, 401)
  assert.equal((await session(ownerSession)).status, 401)
  assert.equal((await session(readerSession)).status, 401)
  const range = await call(path, { headers: { ...auth(token), range: 'bytes=1-3' } })
  assert.equal(range.status, 206)
  assert.equal(await range.text(), 'ack')
  const client = new Client({ name: 'flarehouse-restart', version: '1.0.0' })
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers: auth(token) } }),
    )
    const view = await client.callTool({ name: 'list_packages', arguments: {} })
    assert(!view.isError && JSON.stringify(view).includes('"one"') && !JSON.stringify(view).includes('"two"'))
    const read = async (name: string) =>
      client.callTool({ name: 'read_file', arguments: { format: 'generic', name, file: 'readme.txt' } })
    assert(JSON.stringify(await read('one')).includes('Package one'))
    const denied = await read('two')
    assert(denied.isError && !JSON.stringify(denied).includes('Package two'))
    const revoke = await call('/api/tokens/' + info.id, { method: 'DELETE', headers: auth(rotated) })
    assert.equal(revoke.status, 200)
    await assert.rejects(client.listTools())
  } finally {
    await client.close()
  }
  origin = await start(rotated)
  assert.equal((await call(path, { headers: auth(token) })).status, 401)
  assert.equal((await call(path, { headers: auth(rotated) })).status, 200)
  if (process.platform !== 'win32')
    for (const file of [db, keyPath, join(data, 'cloudflare-secrets.json')]) {
      assert.equal((await stat(file)).mode & 0o077, 0)
    }
  console.log('Local setup, SQLite restarts, owner rotation, ranged reads and MCP SDK revocation passed.')
} finally {
  await instance?.close()
  await rm(temp, { recursive: true, force: true })
}
