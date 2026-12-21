import type { R2Bucket } from '@cloudflare/workers-types'
import { afterEach, describe, it, expect, vi } from 'vitest'
import { r2Store } from '../src/storage/r2'

function binding(put: unknown) {
  return r2Store({ put } as R2Bucket)
}
afterEach(() => {
  vi.useRealTimers()
})

describe('R2 conditional writes', () => {
  it('retries a numeric binding throttle without dropping the original precondition', async () => {
    vi.useFakeTimers()
    const put = vi.fn().mockRejectedValueOnce(new Error('put: Slow down (10058)')).mockResolvedValueOnce(null)
    const write = binding(put).put('packages/generic/one', '{}', 'abc')
    await vi.runAllTimersAsync()
    // Another writer won during backoff. The registry must reload before another attempt.
    expect(await write).toBe(false)
    expect(put).toHaveBeenCalledTimes(2)
    for (const args of put.mock.calls) expect(args[2].onlyIf).toEqual({ etagMatches: 'abc' })
  })
  it('preserves create-only semantics and the R2 checksum on a retried blob', async () => {
    vi.useFakeTimers()
    const put = vi
      .fn()
      .mockRejectedValueOnce(new Error('TooManyRequests'))
      .mockResolvedValueOnce({ etag: 'ok' })
    const digest = 'e'.repeat(64)
    const write = binding(put).put('blobs/sha256/' + digest, new Uint8Array(16), null)
    await vi.runAllTimersAsync()
    expect(await write).toBe(true)
    expect(put).toHaveBeenCalledTimes(2)
    for (const args of put.mock.calls) {
      expect(args[2].onlyIf.get('if-none-match')).toBe('*')
      expect(args[2].sha256).toBe(digest)
      expect(args[2].customMetadata).toBeUndefined()
    }
  })
  it('bounds retries on sustained throttling, and never retries an unrelated failure', async () => {
    vi.useFakeTimers()
    const put = vi.fn().mockRejectedValue(new Error('put: HTTP 429'))
    const result = expect(binding(put).put('tokens/key', '{}', null)).rejects.toThrow('HTTP 429')
    await vi.runAllTimersAsync()
    await result
    expect(put).toHaveBeenCalledTimes(4)
    const other = vi.fn().mockRejectedValue(new Error('put: bad metadata (10012)'))
    await expect(binding(other).put('tokens/key', '{}', null)).rejects.toThrow('10012')
    expect(other).toHaveBeenCalledTimes(1)
  })
  it('only inlines small package documents and enforces a byte limit for non-ASCII metadata', async () => {
    const put = vi.fn().mockResolvedValue({ etag: 'ok' })
    const store = binding(put)
    const value = 'é'.repeat(2048)
    await store.put('packages/npm/one', value, null)
    await store.put('packages/npm/two', value + 'a', null)
    await store.put('tokens/key', '{}', null)
    await store.put('sessions/key', '{}', null)
    const encoded = put.mock.calls[0][2].customMetadata.flarehouse
    expect(Buffer.from(encoded, 'base64').toString()).toEqual(value)
    for (const args of put.mock.calls.slice(1)) expect(args[2].customMetadata).toBeUndefined()
  })
})
