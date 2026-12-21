import { afterEach, describe, it, expect, vi } from 'vitest'
import { Access, grants, randomSecret } from '../src/core/access'
import type { Store } from '../src/storage/store'
import { memoryStore } from '../src/storage/memory'
import { createServer } from '../src/server'
import { routes } from '../src/routes'
import { r2Store } from '../src/storage/r2'
import type { R2Bucket } from '@cloudflare/workers-types'

async function fixture(ttl = 60000) {
  const original = memoryStore()
  const scope = {}
  const owner = randomSecret()
  const get = vi.fn(async (key: string) => {
    const row = await original.get(key)
    return row ? { ...row, version: row.etag } : null
  })
  const currentVersion = vi.fn(async (key: string) => (await original.get(key))?.etag ?? null)
  const store: Store = { ...original, cacheScope: scope, get, currentVersion }
  const access = new Access(store, owner)
  const { token, info } = await access.create({
    name: 'release reader',
    expiresAt: new Date(Date.now() + ttl).toISOString(),
    grants: [{ format: 'npm', pattern: '@example/*', actions: ['read'] }],
  })
  const key = 'tokens/' + info.id
  const identify = () => new Access({ ...store }, owner).identify(token)
  return { access, token, owner, info, key, store, original, get, currentVersion, identify }
}
afterEach(() => vi.useRealTimers())
describe('strong grant revalidation', () => {
  it('requires a live storage version per request, including a new request-bound adapter', async () => {
    const c = await fixture()
    const first = await c.identify()
    expect(grants(first, 'read', 'npm', '@example/sdk')).toBe(true)
    expect(grants(first, 'publish', 'npm', '@example/sdk')).toBe(false)
    expect(grants(first, 'read', 'npm', '@example-other/sdk')).toBe(false)
    expect(() => first.grants[0].actions.push('publish')).toThrow()
    expect(await c.identify()).toEqual(first)
    expect(c.get).toHaveBeenCalledTimes(1)
    expect(c.currentVersion).toHaveBeenCalledExactlyOnceWith(c.key)
    const replacement = c.token.slice(0, -1) + (c.token.endsWith('a') ? 'b' : 'a')
    await expect(c.access.identify(replacement)).rejects.toMatchObject({ status: 401 })
    await c.access.revoke(c.info.id)
    await expect(c.identify()).rejects.toMatchObject({ status: 401 })
  })
  it('does not authorize across a bucket switch or a changed grant', async () => {
    const c = await fixture()
    await c.identify()
    const other = new Access({ ...c.store, cacheScope: {}, get: async () => null }, c.owner)
    await expect(other.identify(c.token)).rejects.toMatchObject({ status: 401 })
    const before = (await c.original.get(c.key))!
    const record = (await before.body.json()) as { info: { grants: unknown[] } }
    record.info.grants = []
    expect(await c.store.put(c.key, JSON.stringify(record), before.etag)).toBe(true)
    expect((await c.identify()).grants).toEqual([])
    expect(c.get).toHaveBeenCalledTimes(2)
  })
  it('denies a mismatched stored identity for direct and session authentication', async () => {
    const c = await fixture()
    const { sid } = await c.access.login(c.token)
    const row = (await c.original.get(c.key))!
    const value = (await row.body.json()) as { info: { id: string } }
    value.info.id = 'owner'
    expect(await c.store.put(c.key, JSON.stringify(value), row.etag)).toBe(true)
    await expect(c.identify()).rejects.toMatchObject({ status: 401 })
    await expect(c.access.session(sid)).rejects.toMatchObject({ status: 401 })
  })
  it('never shares the result of an in-flight check with a subsequent request', async () => {
    const c = await fixture()
    await c.identify()
    const paused = Promise.withResolvers<string | null>()
    c.currentVersion.mockImplementationOnce(() => paused.promise)
    const first = c.identify()
    await c.access.revoke(c.info.id)
    await expect(c.identify()).rejects.toMatchObject({ status: 401 })
    paused.resolve(null)
    await expect(first).rejects.toMatchObject({ status: 401 })
    expect(c.currentVersion).toHaveBeenCalledTimes(2)
  })
  it('requires a new body read when storage cannot supply a version', async () => {
    const c = await fixture()
    const get = vi.fn(c.original.get)
    const access = new Access({ ...c.store, get }, c.owner)
    await access.identify(c.token)
    await access.identify(c.token)
    expect(get).toHaveBeenCalledTimes(2)
    expect(c.currentVersion).not.toHaveBeenCalled()
  })
  it('bounds retained grants and falls back to full reads on large records or eviction', async () => {
    const c = await fixture()
    const broad = await c.access.create({
      name: 'large',
      expiresAt: null,
      grants: Array.from({ length: 64 }, (_, index) => ({
        format: 'npm',
        pattern: '@example/' + 'pkg'.repeat(20) + index,
        actions: ['read'],
      })),
    })
    await c.access.identify(broad.token)
    await c.access.identify(broad.token)
    expect(c.currentVersion).not.toHaveBeenCalled()
    await c.identify()
    for (let i = 0; i < 128; i++) {
      const user = await c.access.create({ name: 'test', expiresAt: null, grants: c.info.grants })
      await c.access.identify(user.token)
    }
    c.get.mockClear()
    await c.identify()
    expect(c.get).toHaveBeenCalledExactlyOnceWith(c.key)
    expect(c.currentVersion).not.toHaveBeenCalled()
  })
  it('checks expiration after the version read finishes', async () => {
    vi.useFakeTimers()
    const c = await fixture(500)
    await c.identify()
    c.currentVersion.mockImplementationOnce(async (key) => {
      const version = (await c.original.get(key))!.etag
      vi.advanceTimersByTime(501)
      return version
    })
    await expect(c.identify()).rejects.toMatchObject({ status: 401 })
  })
  it('fails closed before contacting the artifact cache on a failed version check or a deletion', async () => {
    const c = await fixture()
    await c.identify()
    const app = createServer(c.store)
    const cache = { get: vi.fn(), put: vi.fn() }
    const origin = 'https://example.test'
    const call = (method: string) =>
      app.fetch(
        new Request(origin + '/npm/@example/sdk/-/sdk-1.0.0.tgz', {
          method,
          headers: { authorization: 'Bearer ' + c.token, range: 'bytes=0-1' },
        }),
        { ...routes, origin, ownerKey: c.owner, cache },
      )
    try {
      c.currentVersion.mockRejectedValueOnce(new Error('storage failure'))
      const failure = await call('GET')
      expect(failure.status).toBe(503)
      expect(await failure.text()).not.toContain('storage failure')
      await c.access.revoke(c.info.id)
      expect((await call('HEAD')).status).toBe(401)
      expect((await call('GET')).status).toBe(401)
      expect(cache.get).not.toHaveBeenCalled()
    } finally {
      await app.dispose()
    }
  })
  it('uses the R2 upload version, rejects absent version metadata and distinguishes deletion', async () => {
    const head = vi
      .fn()
      .mockResolvedValueOnce({ version: 'v2', etag: 'same' })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ etag: 'same' })
    const get = vi.fn().mockResolvedValue({ version: 'v1', etag: 'same', body: new Response('test').body })
    const store = r2Store({ head, get } as unknown as R2Bucket)
    expect((await store.get('tokens/id'))?.version).toBe('v1')
    expect(await store.currentVersion!('tokens/id')).toBe('v2')
    expect(await store.currentVersion!('tokens/id')).toBeNull()
    await expect(store.currentVersion!('tokens/id')).rejects.toThrow()
  })
})
