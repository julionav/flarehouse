import { describe, expect, it } from 'vitest'
import { blockSize, defaultUploadBytes, uploadBudget } from '../src/core/limits'
import { memoryStore } from '../src/storage/memory'
import { testRegistry } from './harness'
import { handle } from '../src/protocols/generic'
import { hex } from '../src/core/http'
import { Access, owner, randomSecret } from '../src/core/access'
import { createServer } from '../src/server'
import type { BlobCache } from '../src/core/download'

const path = '/tools%2Fbin/v1/cli'
function payload(size = 2 * blockSize + 91) {
  const data = new Uint8Array(size)
  for (let i = 0; i < size; i += 65536) crypto.getRandomValues(data.subarray(i, i + 65536))
  return data
}
function fragmented(data: Uint8Array, width = 98543): RequestInit {
  let pos = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pos >= data.length) {
        controller.close()
        return
      }
      controller.enqueue(data.subarray(pos, pos + width))
      pos += width
    },
  })
  return { method: 'PUT', body, duplex: 'half' } as RequestInit
}
describe('bounded large uploads', () => {
  it('honors the deployment setting and rejects invalid configuration', () => {
    expect(uploadBudget()).toBe(defaultUploadBytes)
    expect(uploadBudget('1073741824')).toBe(1073741824)
    for (const value of ['0', '-1', '1MB', '1.1', '1e8', '', '9007199254740992'])
      expect(() => uploadBudget(value)).toThrow()
  })
  it('streams across blocks in both directions, including ranges and validators', async () => {
    const store = memoryStore()
    const get = testRegistry('generic', handle, owner, store)
    const data = payload()
    const uploaded = await get(path, fragmented(data))
    expect(uploaded.status).toBe(201)
    const digest = await hex('SHA-256', data)
    expect(await uploaded.json()).toMatchObject({ sha256: digest, size: data.length })
    expect(await store.keys('uploads/')).toEqual([])
    expect(await store.keys('blobs/')).toHaveLength(3)
    const full = await get(path)
    expect(full.status).toBe(200)
    expect(full.headers.get('x-checksum-sha256')).toBe(digest)
    expect(Buffer.compare(Buffer.from(await full.arrayBuffer()), data)).toBe(0)
    for (const [start, end] of [
      [blockSize - 3, blockSize + 8],
      [0, 1023],
      [2 * blockSize - 17, data.length - 1],
      [blockSize, blockSize + 101],
    ]) {
      const range = await get(path, { headers: { range: `bytes=${start}-${end}` } })
      expect(range.status).toBe(206)
      expect(range.headers.get('content-range')).toBe(`bytes ${start}-${end}/${data.length}`)
      expect(Buffer.compare(Buffer.from(await range.arrayBuffer()), data.subarray(start, end + 1))).toBe(0)
    }
    expect((await get(path, { method: 'HEAD' })).headers.get('content-length')).toBe(String(data.length))
    expect((await get(path, { headers: { 'if-none-match': '"' + digest + '"' } })).status).toBe(304)
    expect((await get(path, { headers: { range: 'bytes=' + data.length + '-' } })).status).toBe(416)
    const replay = await get(path, fragmented(data))
    expect(replay.status).toBe(201)
    data[0] ^= 255
    expect((await get(path, fragmented(data))).status).toBe(409)
    expect(await store.keys('blobs/')).toHaveLength(3)
    expect(await store.keys('uploads/')).toEqual([])
  })
  it('rejects real over-budget bytes, including when there is no trusted content length', async () => {
    const store = memoryStore()
    const get = testRegistry('generic', handle, owner, store, blockSize + 3)
    const data = payload(blockSize + 4)
    expect((await get(path, fragmented(data, blockSize + 3))).status).toBe(413)
    expect((await get(path)).status).toBe(404)
    expect(await store.keys('')).toEqual([])
    expect((await get(path, { method: 'PUT', body: 'abc', headers: { 'content-length': '1' } })).status).toBe(
      400,
    )
    expect(
      (await get(path, { method: 'PUT', body: 'x', headers: { 'content-length': String(data.length) } }))
        .status,
    ).toBe(413)
    expect(await store.keys('')).toEqual([])
  })
  it('isolates large cache hits, falls back on truncated blocks and rechecks revocations', async () => {
    const store = memoryStore()
    const origin = 'http://127.0.0.1:8787'
    const root = randomSecret()
    const access = new Access(store, root)
    const { token, info } = await access.create({
      name: 'read',
      expiresAt: null,
      grants: [{ format: 'generic', pattern: 'tools/bin', actions: ['read'] }],
    })
    const other = await access.create({
      name: 'other',
      expiresAt: null,
      grants: [{ format: 'generic', pattern: 'other', actions: ['read'] }],
    })
    const data = payload()
    const saved = new Map<string, Promise<ArrayBuffer>>()
    let lookups = 0
    let corrupt = false
    const cache: BlobCache = {
      async get(key) {
        lookups++
        const body = await saved.get(key)
        if (!body) return
        return new Response(corrupt ? body.slice(1) : body, {
          headers: { 'content-length': String(body.byteLength) },
        })
      },
      put(key, response) {
        saved.set(key, response.arrayBuffer())
      },
    }
    const app = createServer(store)
    const get = (auth: string) =>
      app.fetch(new Request(origin + '/generic' + path, { headers: { authorization: 'Bearer ' + auth } }), {
        ownerKey: root,
        origin,
        adapters: { generic: handle },
        cache,
      })
    try {
      const put = testRegistry('generic', handle, owner, store)
      expect((await put(path, fragmented(data))).status).toBe(201)
      const original = store.get
      let reads = 0
      store.get = async (key, ...args) => {
        if (key.startsWith('blobs/')) reads++
        return original(key, ...args)
      }
      const check = async () => {
        const r = await get(token)
        expect(r.status).toBe(200)
        expect(r.headers.get('cache-control')).toContain('no-store')
        expect(r.headers.get('x-flarehouse-cache')).toBe('BLOCKS')
        expect(Buffer.compare(Buffer.from(await r.arrayBuffer()), data)).toBe(0)
      }
      await check()
      expect(saved.size).toBe(3)
      await check()
      expect(reads).toBe(3)
      corrupt = true
      await check()
      expect(reads).toBe(6)
      const before = lookups
      expect((await get(other.token)).status).toBe(403)
      await access.revoke(info.id)
      expect((await get(token)).status).toBe(401)
      expect(lookups).toBe(before)
    } finally {
      await app.dispose()
    }
  })
  it('never exposes an incomplete artifact after failure or a denied request', async () => {
    const data = payload(blockSize + 99)
    const store = memoryStore()
    const original = store.put
    store.put = async (key, ...args) => {
      if (key.startsWith('blobs/')) throw new Error('simulated storage failure')
      return original(key, ...args)
    }
    const call = testRegistry('generic', handle, owner, store)
    const reader = testRegistry('generic', handle, { id: 'limited', owner: false, grants: [] }, store)
    expect((await reader(path, fragmented(data))).status).toBe(403)
    expect(await store.keys('')).toEqual([])
    expect((await call(path, fragmented(data))).status).toBe(503)
    expect((await call(path)).status).toBe(404)
    expect(await store.keys('')).toEqual([])
  })
})
