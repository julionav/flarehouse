// Bounded per-isolate caches for serialized npm read views.
// EVERY lookup is ONLY performed AFTER core enforces read grants on the package or list.
// Byte budgets cover serialized representations. Indexes and JS objects are estimated separately.
export class LruCache<V> {
  private readonly map = new Map<string, V>()
  private totalBytes = 0
  private lastKey = ''

  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number,
    private readonly maxSingleBytes: number,
    private readonly sizeOf: (value: V) => number,
  ) {}

  get(key: string): V | undefined {
    const hit = this.map.get(key)
    if (hit === undefined) return undefined
    if (this.lastKey !== key && this.map.size > 1) {
      this.map.delete(key)
      this.map.set(key, hit)
      this.lastKey = key
    }
    return hit
  }

  peek(key: string): V | undefined {
    return this.map.get(key)
  }

  set(key: string, value: V): void {
    const existing = this.map.get(key)
    if (existing !== undefined) {
      this.totalBytes -= this.sizeOf(existing)
      this.map.delete(key)
    }
    const size = this.sizeOf(value)
    if (size > this.maxSingleBytes) return
    while (
      this.map.size > 0 &&
      (this.map.size >= this.maxEntries || this.totalBytes + size > this.maxBytes)
    ) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.map.get(oldestKey)
      if (oldest !== undefined) this.totalBytes -= this.sizeOf(oldest)
      this.map.delete(oldestKey)
    }
    this.map.set(key, value)
    this.totalBytes += size
    this.lastKey = key
  }

  clear(): void {
    this.map.clear()
    this.totalBytes = 0
    this.lastKey = ''
  }
}
