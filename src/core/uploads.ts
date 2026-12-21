import { HttpError, type Registry } from '../contract'
import { discardTemporary, readDocument, type Store } from '../storage/store'
import { packageName } from './http'
import { bytesOf } from './files'

const ttl = 24 * 60 * 60 * 1000
interface Session {
  size: number
  parts: Array<{ key: string; length: number }>
  closing?: string
}

export function uploads(
  store: Store,
  context: Pick<Registry, 'format' | 'actor' | 'require' | 'uploadLimit'>,
): Registry['uploads'] {
  function key(name: string, id: string) {
    if (context.format !== 'oci') throw new HttpError(404, 'No upload session')
    context.require('publish', packageName(name))
    const stamp = Number(id.split('-')[0])
    if (!/^\d{13}-[a-f0-9-]{36}$/.test(id) || stamp + ttl < Date.now())
      throw new HttpError(404, 'Unknown upload')
    return 'uploads/oci/' + context.actor + '/' + name + '/' + id
  }
  async function load(name: string, id: string) {
    const path = key(name, id)
    const row = await readDocument<Session>(store, path)
    if (!row) throw new HttpError(404, 'Unknown upload')
    if (row.value.closing) throw new HttpError(409, 'Upload is being finalized')
    return { path, ...row }
  }
  const discard = async (parts: Session['parts']) => {
    await discardTemporary(
      store,
      parts.map((part) => part.key),
    )
  }
  async function read(name: string, id: string) {
    const { path, etag, value } = await load(name, id)
    return {
      byteLength: value.size,
      async *stream() {
        for (const part of value.parts) {
          const row = await store.get(part.key)
          if (!row) throw new HttpError(503, 'Missing upload part')
          const data = new Uint8Array(await row.body.arrayBuffer())
          if (data.length !== part.length) throw new HttpError(503, 'Truncated upload part')
          yield data
        }
      },
      // A final PUT or DELETE may consume only the exact revision it inspected.
      async finish(commit: () => Promise<void>) {
        const closing = crypto.randomUUID()
        if (!(await store.put(path, JSON.stringify({ ...value, closing }), etag)))
          throw new HttpError(409, 'Upload changed while finalizing')
        try {
          await commit()
        } catch (error) {
          const current = await readDocument<Session>(store, path)
          if (current?.value.closing === closing) await store.put(path, JSON.stringify(value), current.etag)
          throw error
        }
        await store.delete(path).catch(() => {})
        await discard(value.parts)
      },
    }
  }
  return {
    async start(name) {
      const id = Date.now() + '-' + crypto.randomUUID()
      if (!(await store.put(key(name, id), JSON.stringify({ size: 0, parts: [] }), null)))
        throw new HttpError(409, 'Retry upload')
      return id
    },
    read,
    async append(name, id, offset, data) {
      const { path, etag, value } = await load(name, id)
      if (value.size !== offset) throw new HttpError(416, 'Upload offset mismatch')
      const size = offset + data.byteLength
      if (size > context.uploadLimit) throw new HttpError(413, 'Blob exceeds upload budget')
      if (!data.byteLength) return offset
      const parts: Session['parts'] = []
      try {
        for await (const bytes of bytesOf(data)) {
          if (parts.length + value.parts.length >= 1024) throw new HttpError(413, 'Too many upload parts')
          const part = { key: path + '/' + crypto.randomUUID(), length: bytes.length }
          if (!(await store.put(part.key, bytes, null))) throw new HttpError(409, 'Upload part conflict')
          parts.push(part)
        }
      } catch (error) {
        await discard(parts)
        throw error
      }
      // Never discard on an ambiguous storage error. The write may have committed.
      if (!(await store.put(path, JSON.stringify({ size, parts: [...value.parts, ...parts] }), etag))) {
        await discard(parts)
        throw new HttpError(409, 'Concurrent upload')
      }
      return size
    },
    async remove(name, id) {
      const session = await read(name, id)
      await session.finish(async () => {})
    },
  }
}
