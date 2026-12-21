import { afterEach, describe, expect, it } from 'vitest'
import { Access, owner, randomSecret } from '../src/core/access'
import { HttpError } from '../src/contract'
import { createServer } from '../src/server'
import { catalog, indexPackages } from '../src/core/catalog'
import { registry } from '../src/core/registry'
import { memoryStore } from '../src/storage/memory'
import { readBytes } from '../src/core/http'
import { handle as generic } from '../src/protocols/generic'
import type { Store } from '../src/storage/store'

const origin = 'https://registry.test'
const auth = (token: string) => ({ authorization: 'Bearer ' + token })
const loginHeaders = { 'content-type': 'application/json', origin, 'x-flarehouse-client': 'web' }
const root = randomSecret()
const grant = { format: 'generic', pattern: 'acme/*', actions: ['read'] }
const limits = { name: 'test', expiresAt: null, grants: [grant] }
const live: Array<ReturnType<typeof createServer>> = []
afterEach(async () => {
  await Promise.all(live.splice(0).map((x) => x.dispose()))
})

function create() {
  const store = memoryStore()
  const access = new Access(store, root)
  const app = createServer(store)
  live.push(app)
  const cache = new Map<string, Response>()
  let hits = 0
  const call = (path: string, init?: RequestInit, ownerKey = root) =>
    app.fetch(new Request(origin + path, init), {
      origin,
      ownerKey,
      adapters: { generic },
      cache: {
        async get(key) {
          const response = cache.get(key)
          if (response) hits++
          return response?.clone()
        },
        put(key, response) {
          cache.set(key, response)
        },
      },
    })
  const put = (name: string, token = root, data = 'data') =>
    call('/generic/' + encodeURIComponent(name) + '/v1/test.txt', {
      method: 'PUT',
      headers: auth(token),
      body: data,
    })
  const login = async (token: string) => {
    const result = await call('/api/session', {
      headers: loginHeaders,
      method: 'POST',
      body: JSON.stringify({ token }),
    })
    expect(result.status).toBe(200)
    const cookie = result.headers.get('set-cookie')!
    expect(cookie).toContain('__Host-flarehouse=')
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('Secure')
    expect(cookie).toContain('SameSite=Strict')
    expect(cookie).not.toContain(token)
    return cookie.split(';')[0]
  }
  return { store, access, call, put, login, hits: () => hits }
}

describe('Authorization and session isolation', () => {
  it('never consults a warm artifact cache for unauthorized or revoked tokens', async () => {
    const { put, access, call, hits } = create()
    const { token, info } = await access.create(limits)
    await put('acme/data')
    const path = '/generic/acme%2Fdata/v1/test.txt'
    expect((await call(path, { headers: auth(root) })).status).toBe(200)
    expect((await call(path, { headers: auth(token) })).status).toBe(200)
    expect(hits()).toBe(1)
    await access.revoke(info.id)
    expect((await call(path, { headers: auth(token) })).status).toBe(401)
    expect((await call(path)).status).toBe(401)
    expect(hits()).toBe(1)
  })
  it('filters listing and denies sibling names, encoded separators, wrong slots and write escalation', async () => {
    const { call, put, access } = create()
    await Promise.all(['acme/ui', 'acme-other/ui', 'acme', 'secret'].map((n) => put(n)))
    const { token } = await access.create(limits)
    const headers = auth(token)
    const result = await call('/api/packages', { headers })
    expect(await result.json()).toMatchObject({ packages: [{ name: 'acme/ui' }] })
    expect((await call('/api/package?format=npm&name=acme%2Fui', { headers })).status).toBe(403)
    for (const name of ['acme-other/ui', 'acme', 'secret']) {
      expect((await call('/generic/' + encodeURIComponent(name) + '/v1/test.txt', { headers })).status).toBe(
        403,
      )
    }
    expect((await call('/generic/acme%2F..%2Fsecret/v1/test.txt', { headers })).status).toBe(400)
    expect((await call('/generic/%ZZ/v1/test.txt', { headers })).status).toBe(400)
    expect((await put('acme/ui', token)).status).toBe(403)
    expect((await call('/api/tokens', { headers })).status).toBe(403)
    expect(
      (await call('/api/tokens', { headers, method: 'POST', body: JSON.stringify(limits) })).status,
    ).toBe(403)
  })
  it('returns secrets once and does not store cleartext tokens or put them in session data', async () => {
    const { call, store, login } = create()
    const cookie = await login(root)
    const created = await call('/api/tokens', {
      method: 'POST',
      headers: { ...loginHeaders, cookie },
      body: JSON.stringify(limits),
    })
    expect(created.status).toBe(201)
    const { token, info } = (await created.json()) as { token: string; info: { id: string } }
    const list = await call('/api/tokens', { headers: { cookie } })
    expect(await list.json()).toEqual({ tokens: [info] })
    const readerCookie = await login(token)
    for (const key of await store.keys('')) {
      const text = key + (await (await store.get(key))?.body.text())
      for (const value of [root, token, cookie.split('=')[1], readerCookie.split('=')[1]])
        expect(text).not.toContain(value)
    }
    expect(
      (await call('/api/tokens/' + info.id, { method: 'DELETE', headers: { cookie, ...loginHeaders } }))
        .status,
    ).toBe(200)
    expect((await call('/api/session', { headers: { cookie: readerCookie } })).status).toBe(401)
  })
  it('rejects cross-origin requests and invalidates sessions at logout and key rotation', async () => {
    const { call, login } = create()
    const cookie = await login(root)
    const mutation = { method: 'POST', body: JSON.stringify(limits) }
    for (const headers of [{ cookie }, { cookie, ...loginHeaders, origin: 'https://untrusted.test' }]) {
      expect((await call('/api/tokens', { ...mutation, headers })).status).toBe(403)
    }
    expect((await call('/generic/', { headers: { cookie } })).status).toBe(401)
    expect((await call('/api/session', { headers: { cookie } }, randomSecret())).status).toBe(401)
    expect(
      (await call('/api/session', { headers: { cookie, ...loginHeaders }, method: 'DELETE' })).status,
    ).toBe(200)
    expect((await call('/api/session', { headers: { cookie } })).status).toBe(401)
  })
  it('validates grants strictly and enforces expiry independently of revocation', async () => {
    const { access, store, call } = create()
    for (const invalid of [
      { ...limits, owner: true },
      { ...limits, expiresAt: '2010-01-01' },
      ...['', '**', '*/*', '../*', '@*', 'a*b', 'acme//x'].map((pattern) => ({
        ...limits,
        grants: [{ ...grant, pattern }],
      })),
    ]) {
      await expect(access.create(invalid)).rejects.toMatchObject({ status: 400 })
    }
    const { token, info } = await access.create(limits)
    const key = 'tokens/' + info.id
    const t = (await store.get(key))!
    const json = (await t.body.json()) as { info: { expiresAt: string } }
    json.info.expiresAt = '2020-01-01T00:00:00Z'
    await store.put(key, JSON.stringify(json), t.etag)
    expect((await call('/api/packages', { headers: auth(token) })).status).toBe(401)
  })
})

describe('Publication and storage invariants', () => {
  function make(store: Store, format: 'generic' | 'oci' = 'generic', identity: typeof owner = owner) {
    return registry({ format, origin, request: new Request(origin + '/generic/'), identity, store })
  }
  const release = (version: string, content = version) => ({
    name: 'example',
    version,
    files: [{ name: 'bin', data: new TextEncoder().encode(content) }],
  })
  it('reads only granted package keys, coalesces overlapping prefixes and paginates in storage order', async () => {
    const store = memoryStore()
    const writer = make(store)
    for (const name of [
      'team/data',
      'team/nested/bin',
      'team',
      'other',
      'extra',
      'team-new',
      'team/aaa',
      'zulu',
      'other-tools',
    ]) {
      await writer.publish({ ...release('v1'), name })
    }
    const prefixes: string[] = [],
      gets: string[] = []
    const observed: Store = {
      ...store,
      async keys(prefix) {
        prefixes.push(prefix)
        return store.keys(prefix)
      },
      async get(key) {
        gets.push(key)
        return store.get(key)
      },
    }
    const limited = {
      id: 'ci',
      owner: false,
      grants: ['team', 'team/*', 'team/nested/*', 'team/data', 'other', 'zulu'].map((pattern) => ({
        ...grant,
        format: 'generic' as const,
        actions: ['read'] as ['read'],
        pattern,
      })),
    }
    const names = ['other', 'team', 'team/aaa', 'team/data', 'team/nested/bin', 'zulu']
    expect((await indexPackages(observed, limited, 'generic')).map((x) => x.name)).toEqual(names)
    expect(prefixes).toEqual(['packages/generic/team/'])
    expect(gets).toEqual(names.map((n) => 'packages/generic/' + n))
    const seen: string[] = []
    let cursor: string | undefined
    do {
      const page = await catalog(observed, limited, new URLSearchParams({ limit: '2', cursor: cursor ?? '' }))
      seen.push(...page.packages.map((p) => p.name))
      cursor = page.cursor
    } while (cursor)
    expect(seen).toEqual(names)
    const exact = {
      ...limited,
      grants: [{ format: '*' as const, actions: ['read'] as ['read'], pattern: 'other' }],
    }
    prefixes.length = 0
    expect((await catalog(observed, exact, new URLSearchParams())).packages.map((p) => p.name)).toEqual([
      'other',
    ])
    expect(prefixes).toHaveLength(0)
  })
  it('does not lose concurrent publishes and keeps independent file identities', async () => {
    const store = memoryStore()
    const r = make(store)
    await Promise.all(Array.from({ length: 20 }, (_, i) => r.publish(release(String(i), 'reused'))))
    const result = await r.get('example')
    expect(new Set(result?.releases.map((x) => x.version)).size).toBe(20)
    expect(await store.keys('blobs/')).toHaveLength(1)
    await r.publish(release('0', 'reused'))
    await expect(r.publish(release('0', 'replacement'))).rejects.toMatchObject({ status: 409 })
    expect((await r.get('example'))?.releases.length).toBe(20)
  })
  it('only one competing content claim wins and no commit survives a storage failure', async () => {
    const store = memoryStore()
    const r = make(store)
    const attempts = await Promise.allSettled([r.publish(release('v1', 'A')), r.publish(release('v1', 'B'))])
    expect(attempts.filter((x) => x.status === 'fulfilled')).toHaveLength(1)
    const broken = make({
      ...store,
      put: async (k, v, e) => {
        if (k.startsWith('packages/')) throw new Error('unavailable')
        return store.put(k, v, e)
      },
    })
    await expect(broken.publish(release('v2'))).rejects.toThrow('unavailable')
    await expect(r.download('example', 'v2', 'bin')).rejects.toMatchObject({ status: 404 })
  })
  it('protects tags and yanking separately and scopes temporary uploads by actor and repository', async () => {
    const store = memoryStore()
    const r = make(store)
    await r.publish(release('v1'))
    const limited = {
      id: 'a',
      owner: false,
      grants: [{ format: '*', actions: ['publish'], pattern: '*' }],
    } satisfies typeof owner
    const publish = make(store, 'generic', limited)
    await expect(publish.tag('example', 'latest', 'v1')).rejects.toMatchObject({ status: 403 })
    await expect(publish.yank('example', 'v1', true)).rejects.toMatchObject({ status: 403 })
    await expect(publish.get('example')).rejects.toMatchObject({ status: 403 })
    const uploads = make(store, 'oci', limited).uploads
    const id = await uploads.start('a')
    await uploads.append('a', id, 0, new Uint8Array([1, 2, 3]))
    await expect(uploads.append('a', id, 0, new Uint8Array())).rejects.toMatchObject({ status: 416 })
    await expect(uploads.read('b', id)).rejects.toMatchObject({ status: 404 })
    await expect(make(store, 'oci').uploads.read('a', id)).rejects.toMatchObject({ status: 404 })
    await uploads.remove('a', id)
    await expect(uploads.read('a', id)).rejects.toMatchObject({ status: 404 })
  })
  it('rejects oversized streams without trusting Content-Length', async () => {
    const req = new Request(origin, { method: 'POST', body: '12345', headers: { 'content-length': '1' } })
    await expect(readBytes(req, 4)).rejects.toBeInstanceOf(HttpError)
  })
  it('serves byte ranges, validators and downloads without active content', async () => {
    const { call, put } = create()
    await put('example')
    const read = (headers: Record<string, string>) =>
      call('/generic/example/v1/test.txt', { headers: { ...auth(root), ...headers } })
    const r = await read({})
    expect(r.headers.get('content-security-policy')).toContain('sandbox')
    expect(r.headers.get('cache-control')).toContain('no-store')
    expect(r.headers.get('content-disposition')).toContain('attachment')
    expect((await read({ 'if-none-match': r.headers.get('etag')! })).status).toBe(304)
    expect(await (await read({ range: 'bytes=-2' })).text()).toBe('ta')
    expect((await read({ range: 'bytes=4-10' })).status).toBe(416)
    expect((await read({ range: 'bytes=0-1', 'if-range': '"wrong"' })).status).toBe(200)
  })
})
