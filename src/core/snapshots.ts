import type { PackageInfo } from '../contract'
import { readDocument, type Entry, type Store } from '../storage/store'

// Parsed read-only snapshots for npm documents. No identities, permissions,
// responses or request objects. Always revalidate against the authoritative store.
interface Snapshot {
  etag: string
  value: PackageInfo
  weight: number
}
type Cache = { entries: Map<string, Snapshot>; weight: number; oversized: Map<string, string> }
const caches = new WeakMap<object, Cache>()
const budget = 8 * 1024 * 1024
const maxEntries = 512
const decoder = new TextDecoder()
const sizes = new WeakMap<PackageInfo, number>()
// Keep serialized npm views isolated when one process hosts independent stores.
// Cache keys contain no storage handles, credentials or user identifiers.
const namespaces = new WeakMap<object, number>()
const revisions = new WeakMap<PackageInfo, { key: string; etag: string }>()
let nextNamespace = 0
function mark(scope: object, value: PackageInfo, etag: string) {
  let namespace = namespaces.get(scope)
  if (namespace === undefined) {
    namespace = ++nextNamespace
    namespaces.set(scope, namespace)
  }
  revisions.set(value, { key: namespace + '\0' + value.name, etag })
}
export const snapshotKey = (doc: PackageInfo) => revisions.get(doc)?.key ?? doc.name
export const snapshotRevision = (doc: PackageInfo) => revisions.get(doc)?.etag ?? ''

export function documentSize(doc: PackageInfo) {
  return sizes.get(doc) ?? new TextEncoder().encode(JSON.stringify(doc)).length
}

function freeze(value: unknown, available: number, depth = 0): number {
  if (available < 0 || depth > 96) return -1
  if (value === null || typeof value !== 'object') return available
  available -= 96
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue
    available = freeze((value as Record<string, unknown>)[key], available - 32, depth + 1)
    if (available < 0) return -1
  }
  Object.freeze(value)
  return available
}

// Write paths always read fresh, mutable state with readDocument for their CAS.
export async function npmSnapshot(store: Store, key: string, entry?: Entry) {
  const scope = store.cacheScope ?? store
  if (!store.getIfChanged) {
    const row = await readDocument<PackageInfo>(store, key)
    if (row) mark(scope, row.value, row.etag)
    return row
  }
  let cache = caches.get(scope)
  if (!cache) {
    cache = { entries: new Map(), oversized: new Map(), weight: 0 }
    caches.set(scope, cache)
  }
  const { entries, oversized } = cache
  const prior = entries.get(key)
  function refresh(prior: Snapshot) {
    if (entries.get(key) === prior) {
      entries.delete(key)
      entries.set(key, prior)
    }
    return prior
  }
  // The authorized listing already contains the authoritative revision and
  // optionally the body. A hit needs neither a second fetch nor JSON parsing.
  if (prior && entry?.etag === prior.etag) return refresh(prior)
  let text: string
  let size: number
  let etag: string
  const inline = entry?.inline
  if (inline !== undefined && entry?.etag) {
    text = inline
    etag = entry.etag
    size = entry.size ?? new TextEncoder().encode(text).length
  } else {
    const row = prior ? await store.getIfChanged(key, prior.etag) : await store.get(key)
    if (row === 'unchanged') {
      if (!prior) throw new Error('Missing package snapshot')
      return refresh(prior)
    }
    if (!row) return null
    const bytes = await row.body.arrayBuffer()
    text = decoder.decode(bytes)
    size = bytes.byteLength
    etag = row.etag
  }
  const value = JSON.parse(text) as PackageInfo
  sizes.set(value, size)
  mark(scope, value, etag)
  if (oversized.get(key) !== etag) {
    const remaining = freeze(value, budget - text.length * 2)
    // A parallel read may have filled this slot while the body was in flight.
    if (remaining < 0) {
      // Remember rejections too, so an oversized history never pays for
      // another freeze traversal until the authoritative revision changes.
      if (oversized.size >= 32) oversized.delete(oversized.keys().next().value!)
      oversized.set(key, etag)
      if (prior && entries.get(key) === prior) {
        entries.delete(key)
        cache.weight -= prior.weight
      }
    } else if (entries.get(key) === prior) {
      oversized.delete(key)
      const weight = budget - remaining
      if (prior) {
        cache.weight -= prior.weight
        entries.delete(key)
      }
      while (entries.size && (cache.weight + weight > budget || entries.size >= maxEntries)) {
        const oldest = entries.keys().next().value!
        cache.weight -= entries.get(oldest)!.weight
        entries.delete(oldest)
      }
      entries.set(key, { etag, value, weight })
      cache.weight += weight
    }
  }
  return { value, etag }
}
