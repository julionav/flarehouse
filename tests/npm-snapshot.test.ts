import { describe, expect, it } from 'vitest'
import type { R2Bucket } from '@cloudflare/workers-types'
import { Access, owner, randomSecret } from '../src/core/access'
import { indexPackages } from '../src/core/catalog'
import { registry } from '../src/core/registry'
import { handle } from '../src/protocols/npm'
import { createServer } from '../src/server'
import { memoryStore } from '../src/storage/memory'
import { r2Store } from '../src/storage/r2'
import type { Store } from '../src/storage/store'

const name = 'revision-sample'
const origin = 'http://127.0.0.1:8787'
const key = 'packages/npm/' + name
function publish(store: Store, version: string) {
  const writer = registry({
    store,
    request: new Request(origin + '/npm/' + name),
    format: 'npm',
    origin,
    identity: owner,
  })
  return writer.publish({
    name,
    version,
    tags: () => ({ latest: version }),
    metadata: { description: 'Release ' + version, readme: 'é'.repeat(20 * 1024) },
    files: [{ name: name + '-' + version + '.tgz', data: new TextEncoder().encode(version) }],
  })
}

function observedStore() {
  const underlying = memoryStore()
  const stats = { first: 0, conditional: 0, matched: 0, offline: false }
  const store: Store = {
    ...underlying,
    async get(k, range) {
      if (k === key) stats.first++
      return underlying.get(k, range)
    },
    async getIfChanged(k, etag) {
      stats.conditional++
      if (stats.offline) throw new Error('Temporary storage failure')
      const item = await underlying.get(k)
      if (item?.etag === etag) {
        stats.matched++
        return 'unchanged'
      }
      return item
    },
    async *entries(prefix) {
      for (const k of await underlying.keys(prefix)) {
        const row = await underlying.get(k)
        if (row) yield { key: k, etag: row.etag }
      }
    },
  }
  return { underlying, stats, store }
}

describe('conditional package snapshots', () => {
  it('verifies every revision and token, including after independent writes, failure and revocation', async () => {
    const { store, stats, underlying } = observedStore()
    const ownerKey = randomSecret()
    const access = new Access(store, ownerKey)
    const token = await access.create({
      name: 'read',
      expiresAt: null,
      grants: [{ format: 'npm', pattern: name, actions: ['read'] }],
    })
    const denied = await access.create({
      name: 'other',
      expiresAt: null,
      grants: [{ format: 'npm', pattern: 'other', actions: ['read'] }],
    })
    const server = createServer(store)
    const get = (tokenValue = token.token, etag?: string) =>
      server.fetch(
        new Request(origin + '/npm/' + name, {
          headers: { authorization: 'Bearer ' + tokenValue, ...(etag ? { 'if-none-match': etag } : {}) },
        }),
        { origin, ownerKey, adapters: { npm: handle } },
      )
    try {
      await publish(underlying, '1.0.0')
      const first = await get()
      expect(first.status).toBe(200)
      const etag = first.headers.get('etag')!
      expect((await get(token.token, etag)).status).toBe(304)
      expect(stats).toMatchObject({ first: 1, conditional: 1, matched: 1 })
      expect((await get(denied.token)).status).toBe(403)
      expect(stats.conditional).toBe(1)
      await publish(underlying, '2.0.0')
      const updated = await get(token.token, etag)
      expect(updated.status).toBe(200)
      expect(await updated.json()).toMatchObject({ 'dist-tags': { latest: '2.0.0' } })
      expect(updated.headers.get('etag')).not.toBe(etag)
      stats.offline = true
      expect((await get()).status).toBe(503)
      stats.offline = false
      await underlying.delete(key)
      expect((await get()).status).toBe(404)
      await access.revoke(token.info.id)
      const before = stats.conditional
      expect((await get()).status).toBe(401)
      expect(stats.conditional).toBe(before)
    } finally {
      await server.dispose()
    }
  })

  it('reuses only the listed revision, never lets consumers mutate it and charges every scan', async () => {
    const { store, stats, underlying } = observedStore()
    await publish(underlying, '1.0.0')
    const expenses: number[] = []
    const scan = () => indexPackages(store, owner, 'npm', (size) => expenses.push(size))
    const [first] = await scan()
    expect(Object.isFrozen(first.releases[0].metadata)).toBe(true)
    expect(() => {
      first.tags.latest = 'forged'
    }).toThrow()
    expect((await scan())[0]).toBe(first)
    expect(expenses).toEqual(Array(2).fill(new TextEncoder().encode(JSON.stringify(first)).length))
    expect(stats.conditional).toBe(0)
    await publish(underlying, '2.0.0')
    expect((await scan())[0].tags.latest).toBe('2.0.0')
    expect(stats.conditional).toBe(1)
    expect(await indexPackages(store, { id: 'other', grants: [], owner: false }, 'npm')).toEqual([])
  })

  it('separates private views for equal names, file digests and publish timestamps across stores and restores', async () => {
    const a = observedStore().store
    const b = observedStore().store
    await publish(a, '1.0.0')
    const stored = await a.get(key)
    const doc = await stored!.body.json()
    const change = async (store: Store, description: string, expected: string | null) => {
      doc.releases[0].metadata.description = description
      expect(await store.put(key, JSON.stringify(doc), expected)).toBe(true)
    }
    await change(b, 'second store', null)
    const read = (store: Store, path: string, etag?: string) => {
      const request = new Request(origin + '/npm/' + name + path, {
        headers: etag ? { 'if-none-match': etag } : {},
      })
      return handle(request, registry({ store, request, format: 'npm', origin, identity: owner }))
    }
    const first = await read(a, '')
    const firstVersion = await read(a, '/latest')
    expect(await first.json()).toMatchObject({ description: 'Release 1.0.0' })
    expect(await firstVersion.json()).toMatchObject({ description: 'Release 1.0.0' })
    const check = async (store: Store, description: string) => {
      const res = await read(store, '', first.headers.get('etag')!)
      const version = await read(store, '/latest', firstVersion.headers.get('etag')!)
      expect(res.status).toBe(200)
      expect(version.status).toBe(200)
      expect(await res.json()).toMatchObject({ description, versions: { '1.0.0': { description } } })
      expect(await version.json()).toMatchObject({ description })
    }
    await check(b, 'second store')
    await change(a, 'restored release', stored!.etag)
    await check(a, 'restored release')
  })

  it('distinguishes a failed R2 precondition, a new revision and a deleted object', async () => {
    const responses = [
      { etag: 'one' },
      { etag: 'two', body: new Response('next').body },
      null,
      { etag: 'unexpected' },
    ]
    const bucket = {
      get: async (k: string, params: unknown) => {
        expect(k).toBe(key)
        expect(params).toEqual({ onlyIf: { etagDoesNotMatch: 'one' } })
        return responses.shift()
      },
    } as unknown as R2Bucket
    const read = () => r2Store(bucket).getIfChanged!(key, 'one')
    expect(await read()).toBe('unchanged')
    const next = await read()
    expect(next).toMatchObject({ etag: 'two' })
    if (next && next !== 'unchanged') expect(await next.body.text()).toBe('next')
    expect(await read()).toBeNull()
    await expect(read()).rejects.toThrow('Unexpected R2 conditional read')
  })
})
