import type { Adapter, Format } from '../src/contract'
import { owner, type Identity } from '../src/core/access'
import { errorResponse } from '../src/core/http'
import { mount, registry } from '../src/core/registry'
import { memoryStore } from '../src/storage/memory'

export function testRegistry(
  format: Format,
  handle: Adapter,
  identity: Identity = owner,
  store = memoryStore(),
  uploadLimit?: number,
  unpackedLimit?: number,
) {
  const origin = 'http://127.0.0.1:8787'
  return async (path: string, init?: RequestInit) => {
    const request = new Request(origin + mount(format) + path, init)
    const session = registry({ origin, format, request, identity, store, uploadLimit, unpackedLimit })
    try {
      const response = await handle(request, session)
      if (request.method === 'HEAD')
        return new Response(null, { status: response.status, headers: response.headers })
      return response
    } catch (error) {
      return errorResponse(error)
    } finally {
      await session.disposeUploads()
    }
  }
}
