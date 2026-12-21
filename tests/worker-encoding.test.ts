import { describe, expect, it } from 'vitest'
import { encodeNpmMetadata } from '../src/worker-encoding'

const full = 'application/json'
const brief = 'application/vnd.npm.install-v1+json'
const url = new URL('http://127.0.0.1:8787/npm/@bench%2Fexample')
const payload = (text: string) => JSON.stringify({ readme: text.repeat(80 * 1024) })

function response(text: string, tag: string, type = full, status = 200, head = false) {
  const data = new TextEncoder().encode(text)
  return new Response(status === 304 || head ? null : data, {
    status,
    headers: {
      etag: tag,
      'content-type': type + '; charset=utf-8',
      'cache-control': 'private, no-store',
      'content-length': String(data.length),
      vary: 'Accept, Authorization',
    },
  })
}
async function decoded(res: Response) {
  return new Response(res.body!.pipeThrough(new DecompressionStream('gzip'))).text()
}

describe('Worker metadata compression', () => {
  it('negotiates valid encoding preferences and honors the original client preference', async () => {
    const scope = {}
    for (const h of ['identity', 'gzip;q=0, br', 'br;q=1, gzip;q=0.00', '*', 'gzip;q=invalid', '']) {
      const r = await encodeNpmMetadata(
        new Request(url, { headers: { 'accept-encoding': h } }),
        url,
        response(payload('abc'), '"doc"'),
        scope,
        '1',
      )
      expect(r.headers.get('content-encoding')).toBeNull()
      expect(r.headers.get('vary')).toContain('Accept-Encoding')
      expect(await r.text()).toBe(payload('abc'))
    }
    const original = Object.assign(new Request(url, { headers: { 'accept-encoding': 'br, gzip' } }), {
      cf: { clientAcceptEncoding: 'identity' },
    })
    const res = await encodeNpmMetadata(original, url, response(payload('abc'), '"doc"'), scope, '1')
    expect(res.headers.has('content-encoding')).toBe(false)
  })
  it('preserves bytes and separates package revisions, representations, origins, scopes and epochs', async () => {
    const store = {}
    const call = async (text: string, tag = '"a"', type = full, target = url, scope = store, epoch = 'a') => {
      const req = new Request(target, { headers: { 'accept-encoding': 'br, gzip;q=0.8' } })
      const res = await encodeNpmMetadata(req, target, response(payload(text), tag, type), scope, epoch)
      expect(res.headers.get('content-encoding')).toBe('gzip')
      expect(res.headers.get('cache-control')).toBe('private, no-store')
      expect(res.headers.get('etag')).toBe('W/' + tag)
      expect(Number(res.headers.get('content-length'))).toBeLessThan(2000)
      expect(await decoded(res)).toBe(payload(text))
    }
    await call('á')
    await call('á')
    await call('b', '"b"')
    await call('c', '"b"', brief)
    await call('d', '"a"', full, new URL('/npm/another', url))
    await call('e', '"a"', full, new URL(url.pathname, 'http://localhost:9001'))
    await call('f', '"a"', full, url, {})
    await call('g', '"a"', full, url, store, 'b')
  })
  it('returns bodyless validators and HEAD with the correct representation length', async () => {
    const store = {}
    const act = (method: string, status: number) =>
      encodeNpmMetadata(
        new Request(url, { method, headers: { 'accept-encoding': 'gzip' } }),
        url,
        response(payload('a'), '"doc"', full, status, method === 'HEAD'),
        store,
        '1',
      )
    const first = await act('GET', 200)
    const head = await act('HEAD', 200)
    const condition = await act('GET', 304)
    expect(head.body).toBeNull()
    expect(head.headers.get('content-length')).toEqual(first.headers.get('content-length'))
    expect(condition.status).toBe(304)
    expect(condition.body).toBeNull()
    expect(condition.headers.get('etag')).toBe(first.headers.get('etag'))
    expect(condition.headers.has('content-length')).toBe(false)
  })
  it('leaves unauthorized, non-metadata, query and per-grant results untouched', async () => {
    const store = {}
    for (const [path, status, type] of [
      ['/npm/example', 403, full],
      ['/npm/example', 401, full],
      ['/npm/-/v1/search', 200, full],
      ['/npm/example/-/example-1.0.0.tgz', 200, 'application/octet-stream'],
      ['/npm/example?query=true', 200, full],
      ['/generic/example/v1/a', 200, full],
    ] as const) {
      const target = new URL(path, url)
      const req = new Request(target, { headers: { 'accept-encoding': 'gzip' } })
      const raw = response(payload('x'), '"doc"', type, status)
      expect(await encodeNpmMetadata(req, target, raw, store, '1')).toBe(raw)
      expect(raw.headers.get('content-encoding')).toBeNull()
    }
  })
})
