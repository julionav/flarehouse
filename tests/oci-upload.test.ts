import { describe, expect, it } from 'vitest'
import { owner } from '../src/core/access'
import { hex } from '../src/core/http'
import { blockSize } from '../src/core/limits'
import { uploads } from '../src/core/uploads'
import { handle } from '../src/protocols/oci'
import { memoryStore } from '../src/storage/memory'
import { testRegistry } from './harness'

describe('multipart OCI uploads', () => {
  it('preserves a large session after a failed digest and publishes a final tail exactly once', async () => {
    const bytes = new Uint8Array(2 * blockSize + 800)
    for (let i = 0; i < bytes.length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536))
    const digest = 'sha256:' + (await hex('SHA-256', bytes))
    const store = memoryStore()
    const call = testRegistry('oci', handle, owner, store, bytes.length)
    const prefix = '/demo/blobs/uploads/'
    const started = await call(prefix, { method: 'POST' })
    expect(started.status).toBe(202)
    const path = prefix + started.headers.get('docker-upload-uuid')
    const patch = async (start: number, end: number) => {
      const result = await call(path, {
        method: 'PATCH',
        headers: { 'content-range': start + '-' + (end - 1) },
        body: bytes.slice(start, end),
      })
      expect(result.status).toBe(202)
      expect(result.headers.get('range')).toBe('0-' + (end - 1))
    }
    const tail = bytes.length - 90
    await patch(0, blockSize + 27)
    await patch(blockSize + 27, tail)
    expect((await call(path, { method: 'PATCH', body: new Uint8Array(91) })).status).toBe(413)
    expect((await call(path + '?digest=sha256:' + '0'.repeat(64), { method: 'PUT' })).status).toBe(400)
    expect((await call(path)).headers.get('range')).toBe('0-' + (tail - 1))
    expect(await store.keys('blobs/')).toEqual([])
    expect(await store.keys('uploads/staging/')).toEqual([])
    const done = await call(path + '?digest=' + digest, {
      method: 'PUT',
      body: bytes.slice(tail),
      headers: { 'content-range': tail + '-' + (bytes.length - 1) },
    })
    expect(done.status).toBe(201)
    expect((await call(path)).status).toBe(404)
    expect(await store.keys('uploads/')).toEqual([])
    const download = await call('/demo/blobs/' + digest)
    expect(Buffer.compare(Buffer.from(await download.arrayBuffer()), bytes)).toBe(0)
  })
  it('rejects stale finalization and allows a retry after a failed commit', async () => {
    const store = memoryStore()
    const sessions = uploads(store, { format: 'oci', actor: 'owner', require: () => {}, uploadLimit: 32 })
    const id = await sessions.start('demo')
    const stale = await sessions.read('demo', id)
    await sessions.append('demo', id, 0, new Uint8Array([1, 2]))
    let called = false
    await expect(
      stale.finish(async () => {
        called = true
      }),
    ).rejects.toMatchObject({ status: 409 })
    expect(called).toBe(false)
    const revision = await sessions.read('demo', id)
    await expect(
      revision.finish(async () => {
        await expect(sessions.append('demo', id, 2, new Uint8Array([3]))).rejects.toMatchObject({
          status: 409,
        })
        throw new Error('failed commit')
      }),
    ).rejects.toThrow('failed commit')
    expect((await sessions.read('demo', id)).byteLength).toBe(2)
    await sessions.remove('demo', id)
    expect(await store.keys('')).toEqual([])
  })
})
