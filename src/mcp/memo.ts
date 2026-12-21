import type { Format, PackageInfo } from '../contract.ts'
import type { RegistryProvider, RegistryReader as Registry } from './types.ts'

/**
 * Request-scoped memoizer for a single handleMcp() invocation.
 * Never persists across HTTP requests or caller tokens. Deduplicates
 * registry construction, list(), and get() within batch/multi-tool requests
 * while preserving every read-grant check.
 */
export function createRequestScopedRegistryProvider(baseProvider: RegistryProvider): RegistryProvider {
  const registries = new Map<Format, Registry>()
  const factoryErrors = new Map<Format, unknown>()

  return (format: Format): Registry => {
    if (factoryErrors.has(format)) {
      throw factoryErrors.get(format)
    }
    const cached = registries.get(format)
    if (cached) return cached

    let inner: Registry
    try {
      inner = baseProvider(format)
    } catch (err) {
      factoryErrors.set(format, err)
      throw err
    }

    let listPromise: Promise<PackageInfo[]> | null = null
    const getPromises = new Map<string, Promise<PackageInfo | null>>()

    const wrapped: Registry = {
      format: inner.format,
      base: inner.base,
      actor: inner.actor,
      can: (action, name) => inner.can(action, name),
      require: (action, name) => inner.require(action, name),
      download: (name, version, filename) => inner.download(name, version, filename),
      list(): Promise<PackageInfo[]> {
        if (!listPromise) {
          listPromise = inner.list().then((packages) => {
            for (const pkg of packages) {
              if (!getPromises.has(pkg.name) && inner.can('read', pkg.name)) {
                getPromises.set(pkg.name, Promise.resolve(pkg))
              }
            }
            return packages
          })
        }
        return listPromise
      },
      get(name: string): Promise<PackageInfo | null> {
        // Always check read permission before touching request-local memo.
        inner.require('read', name)
        const existing = getPromises.get(name)
        if (existing) return existing
        const pending = inner.get(name)
        getPromises.set(name, pending)
        return pending
      },
    }

    registries.set(format, wrapped)
    return wrapped
  }
}
