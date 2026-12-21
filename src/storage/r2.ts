import type { R2Bucket } from '@cloudflare/workers-types'
import type { Store } from './store'

// Small package documents fit alongside their own R2 object, saving a GET per row in a listing.
// Stay below R2's 8 KiB metadata cap even after ASCII encoding. Never duplicate token or session data.
function inlineDocument(key: string, data: Uint8Array | string) {
  if (!key.startsWith('packages/') || typeof data !== 'string' || data.length > 4096) return undefined
  const bytes = new TextEncoder().encode(data)
  if (bytes.length > 4096) return undefined
  return { flarehouse: btoa(String.fromCharCode(...bytes)) }
}

async function retryWrite<T>(write: () => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await write()
    } catch (error) {
      if (
        attempt >= 3 ||
        !(error instanceof Error) ||
        !/\(10058\)$|\b429\b|TooManyRequests|rate.?limit/i.test(error.message)
      )
        throw error
      await new Promise((resolve) => setTimeout(resolve, 1050 * 2 ** attempt + Math.random() * 250))
    }
  }
}

export function r2Store(bucket: R2Bucket): Store {
  return {
    cacheScope: bucket,
    async currentVersion(key) {
      const item = await bucket.head(key)
      if (!item) return null
      if (!item.version) throw new Error('Missing R2 object version')
      return item.version
    },
    async getIfChanged(key, etag) {
      const item = await bucket.get(key, { onlyIf: { etagDoesNotMatch: etag } })
      if (!item) return null
      if (!('body' in item) || !item.body) {
        if (item.etag === etag) return 'unchanged'
        throw new Error('Unexpected R2 conditional read')
      }
      return { etag: item.etag, body: new Response(item.body as unknown as ReadableStream) }
    },
    async get(key, range) {
      const item = await bucket.get(key, range ? { range } : {})
      if (!item) return null
      return {
        version: item.version,
        etag: item.etag,
        body: new Response(item.body as unknown as ReadableStream),
      }
    },
    async put(key, data, expected) {
      const onlyIf = expected === null ? new Headers({ 'If-None-Match': '*' }) : { etagMatches: expected }
      const checksum = key.startsWith('blobs/sha256/') ? { sha256: key.slice('blobs/sha256/'.length) } : {}
      const customMetadata = inlineDocument(key, data)
      return retryWrite(
        async () => (await bucket.put(key, data, { onlyIf, customMetadata, ...checksum })) !== null,
      )
    },
    async deleteMany(keys) {
      for (let offset = 0; offset < keys.length; offset += 1000)
        await bucket.delete(keys.slice(offset, offset + 1000))
    },
    async delete(key) {
      await bucket.delete(key)
    },
    async *entries(prefix, after) {
      let cursor: string | undefined
      do {
        const page = await bucket.list({
          prefix,
          ...(cursor ? { cursor } : { startAfter: after }),
          include: ['customMetadata'],
          limit: 256,
        })
        for (const item of page.objects) {
          const encoded = item.customMetadata?.flarehouse
          yield {
            key: item.key,
            etag: item.etag,
            size: item.size,
            get inline() {
              return encoded
                ? new TextDecoder().decode(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)))
                : undefined
            },
          }
        }
        cursor = page.truncated ? page.cursor : undefined
      } while (cursor)
    },
    async keys(prefix) {
      const result: string[] = []
      let cursor: string | undefined
      do {
        const page = await bucket.list({ prefix, cursor })
        for (const obj of page.objects) result.push(obj.key)
        cursor = page.truncated ? page.cursor : undefined
      } while (cursor)
      return result
    },
  }
}
