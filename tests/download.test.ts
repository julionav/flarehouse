import { describe, expect, it } from 'vitest'
import { download, blobKey, type BlobCache } from '../src/core/download'
import { memoryStore } from '../src/storage/memory'
import { hex } from '../src/core/http'

async function setup(contentRange = 'bytes 4-5/6', length = '2') {
  const store = memoryStore()
  const data = new TextEncoder().encode('abcdef')
  const sha256 = await hex('SHA-256', data)
  const file = { name: 'file.bin', sha256, size: data.length, contentType: 'application/octet-stream' }
  await store.put(blobKey(sha256), data, null)
  const etag = '"' + sha256 + '"'
  const requests: Array<string | undefined> = []
  let resolves = 0
  const cache: BlobCache = {
    async get(_, range) {
      requests.push(range)
      const headers = { etag, 'cache-control': 'public, immutable' }
      if (!range) return new Response('abcdef', { headers: { ...headers, 'content-length': '6' } })
      return new Response(contentRange === 'bytes 4-5/6' ? 'ef' : 'xx', {
        status: 206,
        headers: { ...headers, 'content-range': contentRange, 'content-length': length },
      })
    },
    put() {
      throw new Error('A partial response must never replace a complete cached copy')
    },
  }
  const read = (headers: Record<string, string>, method = 'GET') =>
    download(
      new Request('https://example.invalid/file', { headers, method }),
      store,
      cache,
      'generic',
      'demo',
      '1.0.0',
      file.name,
      async () => {
        resolves++
        return file
      },
    )
  return { read, requests, etag, resolves: () => resolves }
}

describe('authorized range delivery', () => {
  it('serves exact partial cache hits with private headers and normal validation', async () => {
    const { read, requests, etag, resolves } = await setup()
    for (const range of ['bytes=-2', 'bytes=4-', 'bytes=4-100']) {
      const result = await read({ range })
      expect(result.status).toBe(206)
      expect(result.headers.get('content-range')).toBe('bytes 4-5/6')
      expect(result.headers.get('x-flarehouse-cache')).toBe('HIT')
      expect(result.headers.get('cache-control')).toBe('private, no-store')
      expect(await result.text()).toBe('ef')
    }
    const unchanged = await read({ range: 'bytes=4-5', 'if-none-match': etag })
    expect(unchanged.status).toBe(304)
    expect(unchanged.body).toBeNull()
    expect(requests).toEqual(['bytes=-2', 'bytes=4-', 'bytes=4-100', 'bytes=4-5'])
    expect(resolves()).toBe(0)
  })

  it('never forwards credentials, conditional range headers or multi-ranges to the cache', async () => {
    const { read, requests, etag } = await setup()
    const miss = await read({ range: 'bytes=-2', 'if-range': '"old"', authorization: 'Bearer test' })
    expect(miss.status).toBe(200)
    expect(await miss.text()).toBe('abcdef')
    const ok = await read({ range: 'bytes=-2', 'if-range': etag })
    expect(ok.status).toBe(206)
    expect(await ok.text()).toBe('ef')
    const head = await read({ range: 'bytes=-2' }, 'HEAD')
    expect(head.status).toBe(200)
    expect(head.body).toBeNull()
    await expect(read({ range: 'bytes=0-1,3-4' })).rejects.toMatchObject({ status: 416 })
    expect(requests).toEqual([undefined, undefined, undefined, undefined])
  })

  it.each([
    ['bytes 0-1/6', '2'],
    ['bytes 4-5/6', '3'],
    ['bytes 4-5/8', '2'],
    ['bytes */6', '2'],
  ])(
    'falls back to durable bytes on an inconsistent cache slice %s with length %s',
    async (contentRange, length) => {
      const { read, resolves } = await setup(contentRange, length)
      const result = await read({ range: 'bytes=-2' })
      expect(result.status).toBe(206)
      expect(result.headers.get('x-flarehouse-cache')).toBe('MISS')
      expect(result.headers.get('content-range')).toBe('bytes 4-5/6')
      expect(await result.text()).toBe('ef')
      expect(resolves()).toBe(1)
    },
  )
})
