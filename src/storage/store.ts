import { Context, Layer } from 'effect'
import { HttpError } from '../contract'

export type Stored = { etag: string; body: Response; version?: string }
export type Data = string | Uint8Array
export type Entry = { key: string; etag?: string; size?: number; inline?: string }

export interface ByteSlice {
  offset: number
  length: number
}

export interface Store {
  get(key: string, range?: ByteSlice): Promise<Stored | null>
  // Unique per write, with strongly consistent reads and deletion. Never a cached observation.
  currentVersion?(key: string): Promise<string | null>
  // An atomic read of the current revision. Never return 'unchanged' for a missing object.
  getIfChanged?(key: string, etag: string): Promise<Stored | null | 'unchanged'>
  readonly cacheScope?: object
  // null creates an absent key. A non-null ETag replaces exactly that revision.
  put(key: string, value: Data, expected: string | null): Promise<boolean>
  // Backends may batch cleanup of temporary uploads.
  deleteMany?(keys: string[]): Promise<void>
  delete(key: string): Promise<void>
  keys(prefix: string): Promise<string[]>
  // A backend can inline small documents from the exact revision returned by its listing.
  entries?(prefix: string, after?: string): AsyncIterable<Entry>
}

export async function* entries(store: Store, prefix: string, after?: string): AsyncGenerator<Entry> {
  if (store.entries) return yield* store.entries(prefix, after)
  for (const key of await store.keys(prefix)) {
    if (!after || key > after) yield { key }
  }
}

export class Storage extends Context.Service<Storage, Store>()('flarehouse/storage/Storage') {
  static layer(store: Store) {
    return Layer.succeed(Storage, store)
  }
}

export async function readDocument<T>(store: Store, key: string) {
  const result = await store.get(key)
  if (!result) return null
  return { value: (await result.body.json()) as T, etag: result.etag }
}

export async function mapBounded<A, B>(values: A[], fn: (value: A) => Promise<B>, concurrency = 4) {
  const results: B[] = []
  let i = 0
  let failed = false
  async function run() {
    while (!failed && i < values.length) {
      const position = i++
      try {
        results[position] = await fn(values[position])
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  // Let already-started writes settle before the caller cleans up their inputs.
  const settled = await Promise.allSettled(Array.from({ length: Math.min(concurrency, values.length) }, run))
  for (const result of settled) if (result.status === 'rejected') throw result.reason
  return results
}

export async function discardTemporary(store: Store, keys: string[]) {
  if (!keys.length) return
  if (keys.some((k) => !k.startsWith('uploads/'))) throw new Error('Invalid temporary object')
  if (store.deleteMany) await store.deleteMany(keys).catch(() => {})
  else await mapBounded(keys, async (key) => store.delete(key).catch(() => {}))
}

export function contention(): never {
  throw new HttpError(503, 'Concurrent update, retry shortly', { 'retry-after': '2' })
}
