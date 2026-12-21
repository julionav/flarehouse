import { afterEach, describe, expect, it, vi } from 'vitest'
import { edgeCache } from '../src/worker-cache'

const origin = 'http://127.0.0.1:8787'
afterEach(() => vi.unstubAllGlobals())

describe('Worker artifact cache', () => {
  it('bounds outstanding writes and frees capacity when a fill finishes', async () => {
    const done: Array<() => void> = []
    const writes: string[] = []
    const open = vi.fn(async () => ({
      async put(key: string, value: Response) {
        expect(value.headers.get('cache-control')).toMatch(/immutable/)
        writes.push(key)
        await new Promise<void>((resolve) => done.push(resolve))
      },
    }))
    vi.stubGlobal('caches', { open })
    const pending: Promise<unknown>[] = []
    const cache = edgeCache(
      origin,
      {
        waitUntil: (p) => {
          pending.push(p)
        },
      },
      'one',
    )
    expect(open).not.toHaveBeenCalled()
    cache.put('block/1', new Response('1'))
    cache.put('block/2', new Response('2'))
    const skipped = vi.fn()
    cache.put('block/3', new Response(new ReadableStream({ cancel: skipped })))
    await Promise.resolve()
    expect(skipped).toHaveBeenCalledOnce()
    expect(pending).toHaveLength(2)
    expect(writes).toEqual([origin + '/_internal/immutable/block/1', origin + '/_internal/immutable/block/2'])
    done[0]()
    await pending[0]
    cache.put('block/4', new Response('4'))
    await Promise.resolve()
    expect(writes.at(-1)).toBe(origin + '/_internal/immutable/block/4')
    expect(open).toHaveBeenCalledOnce()
    done[1]()
    done[2]()
    await Promise.all(pending)
  })
  it('treats a failed open as a miss and drops optional fills', async () => {
    vi.stubGlobal('caches', {
      open: async () => {
        throw new Error('cache unavailable')
      },
    })
    const pending: Promise<unknown>[] = []
    const cache = edgeCache(
      origin,
      {
        waitUntil: (p) => {
          pending.push(p)
        },
      },
      'two',
    )
    expect(await cache.get('block/7')).toBeUndefined()
    const skipped = vi.fn()
    cache.put('block/7', new Response(new ReadableStream({ cancel: skipped })))
    await Promise.all(pending)
    expect(skipped).toHaveBeenCalledOnce()
  })
})
