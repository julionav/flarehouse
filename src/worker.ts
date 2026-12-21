import type { ExecutionContext, Fetcher, R2Bucket } from '@cloudflare/workers-types'
import { encodeNpmMetadata } from './worker-encoding'
import { createServer } from './server'
import { r2Store } from './storage/r2'
import { routes } from './routes'
import { uploadBudget, unpackedBudget } from './core/limits'
import { edgeCache } from './worker-cache'

interface Env {
  BUCKET: R2Bucket
  ASSETS: Fetcher
  FLAREHOUSE_OWNER_TOKEN: string
  FLAREHOUSE_ORIGIN?: string
  FLAREHOUSE_CACHE_EPOCH?: string
  FLAREHOUSE_MAX_UPLOAD_BYTES?: string
  FLAREHOUSE_MAX_UNPACKED_BYTES?: string
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url)
    if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
      return new Response('HTTPS required', { status: 400 })
    const origin = env.FLAREHOUSE_ORIGIN || url.origin
    let uploadLimit: number
    let unpackedLimit: number
    try {
      uploadLimit = uploadBudget(env.FLAREHOUSE_MAX_UPLOAD_BYTES)
      unpackedLimit = unpackedBudget(env.FLAREHOUSE_MAX_UNPACKED_BYTES)
    } catch {
      return new Response('Invalid upload configuration', { status: 503 })
    }
    const server = createServer(r2Store(env.BUCKET))
    try {
      const response = await server.fetch(request, {
        ...routes,
        origin,
        ownerKey: env.FLAREHOUSE_OWNER_TOKEN,
        uploadLimit,
        unpackedLimit,
        cache: edgeCache(origin, ctx, env.FLAREHOUSE_CACHE_EPOCH ?? '1'),
        asset: async (path) => (await env.ASSETS.fetch(new URL(path, origin).href)) as unknown as Response,
      })
      return await encodeNpmMetadata(request, url, response, env.BUCKET, env.FLAREHOUSE_CACHE_EPOCH ?? '1')
    } finally {
      ctx.waitUntil(server.dispose())
    }
  },
}
