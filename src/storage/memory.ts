import type { Store } from './store'

export function memoryStore(): Store {
  const items = new Map<string, { etag: string; value: string | Uint8Array<ArrayBuffer> }>()
  return {
    async get(key, range) {
      const item = items.get(key)
      return item
        ? {
            etag: item.etag,
            body: new Response(
              range ? item.value.slice(range.offset, range.offset + range.length) : item.value,
            ),
          }
        : null
    },
    async put(key, value, expected) {
      if ((items.get(key)?.etag ?? null) !== expected) return false
      items.set(key, {
        etag: crypto.randomUUID(),
        value: typeof value === 'string' ? value : new Uint8Array(value),
      })
      return true
    },
    async delete(key) {
      items.delete(key)
    },
    async keys(prefix) {
      return [...items.keys()].filter((k) => k.startsWith(prefix)).sort()
    },
  }
}
