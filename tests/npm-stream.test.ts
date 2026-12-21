import { describe, expect, it } from 'vitest'
import { owner } from '../src/core/access'
import { blockSize } from '../src/core/limits'
import { handle } from '../src/protocols/npm'
import { buildPublishBody } from '../src/protocols/npm/test-utils'
import { memoryStore } from '../src/storage/memory'
import { testRegistry } from './harness'

const name = 'streamed'
const version = '1.0.0'
const path = '/' + name

function stream(input: string, width = 1): RequestInit {
  const bytes = new TextEncoder().encode(input)
  let offset = 0
  return {
    method: 'PUT',
    duplex: 'half',
    body: new ReadableStream<Uint8Array>({
      pull(c) {
        if (offset >= bytes.length) return c.close()
        c.enqueue(bytes.subarray(offset, offset + width))
        offset += width
      },
    }),
  } as RequestInit
}

describe('streamed npm publish', () => {
  it('handles split escapes, UTF-8, nested data keys and metadata on both sides of data', async () => {
    const call = testRegistry('npm', handle)
    const info = await buildPublishBody({
      name,
      version,
      manifestExtra: { description: '📦\n"é"', config: { data: 'not an attachment' } },
    })
    const text = JSON.stringify(info.body)
      .replace('"_attachments"', '"\\u005fattachments"')
      .replace('"data":"H', '"d\\u0061ta":"\\u0048\\n')
    const res = await call(path, stream(text))
    expect(res.status).toBe(201)
    const versionInfo = await call(path + '/' + version)
    expect(await versionInfo.json()).toMatchObject({
      description: '📦\n"é"',
      config: { data: 'not an attachment' },
      dist: { integrity: info.integrity },
    })
    const tarball = await call(path + '/-/' + name + '-' + version + '.tgz')
    expect(Buffer.compare(Buffer.from(await tarball.arrayBuffer()), info.tarball)).toBe(0)
  })
  it('does not promote malformed, duplicate, truncated or mismatched content', async () => {
    const store = memoryStore()
    const call = testRegistry('npm', handle, owner, store)
    const { body, shasum } = await buildPublishBody({ name, version })
    const text = JSON.stringify(body)
    for (const candidate of [
      text.replace('"data":"', '"data":"QUJD=","data":"'),
      text.replace('"data":"', '"data":"YQ=='),
      text.replace('"data":"', '"data":"\\u0000'),
      text.replace('"data":"', '"data":"\\z'),
      text.replace(shasum, '0'.repeat(40)),
      text.replace('"name":"streamed"', '"name":"other"'),
      text.slice(0, -1),
      text.slice(0, -7) + '\\',
      text.replace('"_attachments"', '"__proto__":{},"_attachments"'),
    ]) {
      expect((await call(path, stream(candidate, 13))).status).toBe(400)
    }
    expect((await call(path, { method: 'PUT', body: text, headers: { 'content-length': '1' } })).status).toBe(
      400,
    )
    expect(await store.keys('')).toEqual([])
  })
  it('cleans temporary blocks when late JSON or metadata validation fails', async () => {
    const store = memoryStore()
    let staged = 0
    const put = store.put
    store.put = async (key, ...args) => {
      if (key.startsWith('uploads/staging/')) staged++
      return put(key, ...args)
    }
    const call = testRegistry('npm', handle, owner, store)
    const { body } = await buildPublishBody({ name, version, tarball: new Uint8Array(blockSize + 123) })
    const text = JSON.stringify(body)
    expect((await call(path, stream(text.slice(0, -1), 65533))).status).toBe(400)
    expect((await call(path, stream(text.replace('"_id":"streamed"', '"_id":"other"'), 65533))).status).toBe(
      400,
    )
    expect(staged).toBeGreaterThan(0)
    expect(await store.keys('')).toEqual([])
  })
  it('rejects an over-budget body independently of the attachment size', async () => {
    const text = JSON.stringify((await buildPublishBody({ name, version })).body)
    const call = testRegistry('npm', handle, owner, memoryStore(), text.length - 1)
    expect((await call(path, stream(text, 25))).status).toBe(413)
    const ok = testRegistry('npm', handle, owner, memoryStore(), text.length)
    expect((await ok(path, stream(text, 25))).status).toBe(201)
  })
})
