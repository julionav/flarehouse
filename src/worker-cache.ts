import type { ExecutionContext } from '@cloudflare/workers-types'
import type { BlobCache } from './core/download'

// Request-local. Never reuse Cache handles or background promises across requests.
export function edgeCache(
  origin: string,
  ctx: Pick<ExecutionContext, 'waitUntil'>,
  epoch: string,
): BlobCache {
  let opening: Promise<Cache> | undefined
  const open = () => (opening ??= caches.open('flarehouse-artifacts-' + epoch))
  const url = (key: string) => origin + '/_internal/immutable/' + key
  let filling = 0
  return {
    async get(key, range) {
      try {
        const request = range ? new Request(url(key), { headers: { range } }) : url(key)
        return await (await open()).match(request)
      } catch {
        return undefined
      }
    },
    put(key, value) {
      // A fast reader must not queue an entire large upload behind slow cache
      // writes. Drop speculative fills when two full blocks are still pending.
      if (filling >= 2) {
        void value.body?.cancel().catch(() => {})
        return
      }
      filling++
      async function fill() {
        try {
          value.headers.set('cache-control', 'public, max-age=2592000, immutable')
          await (await open()).put(url(key), value)
        } catch {
          // This branch only owns an internal response. Client reads remain private.
          void value.body?.cancel().catch(() => {})
        } finally {
          filling--
        }
      }
      ctx.waitUntil(fill())
    },
  }
}
