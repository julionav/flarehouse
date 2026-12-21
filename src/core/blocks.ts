import { HttpError, type FileInfo } from '../contract'
import type { ByteSlice, Store } from '../storage/store'
import { blockSize as maxBlockSize } from './limits'
import { blobKey } from './files'
import type { BlobCache } from './download'

// One bounded block per pull. Only request the data intersecting the selected interval.
// A fixed-size arrayBuffer avoids a JS stream handoff for every tiny R2 transport fragment.
export async function openBlocks(store: Store, file: FileInfo, slice?: ByteSlice, cache?: BlobCache) {
  const { blockSize, digests } = file.blocks!
  if (
    !Number.isSafeInteger(blockSize) ||
    blockSize <= 0 ||
    blockSize > maxBlockSize ||
    Math.ceil(file.size / blockSize) !== digests.length
  )
    throw new HttpError(503, 'Inconsistent artifact layout')
  const start = slice?.offset ?? 0
  const end = start + (slice?.length ?? file.size)
  let index = Math.floor(start / blockSize)
  let cancelled = false
  let active: Response | undefined
  async function open() {
    const sha = digests[index]
    if (!sha || !/^[a-f0-9]{64}$/.test(sha)) throw new HttpError(503, 'Invalid artifact block')
    const offset = Math.max(0, start - index * blockSize)
    const size = Math.min(blockSize, file.size - index * blockSize)
    const length = Math.min(size, end - index * blockSize) - offset
    const complete = offset === 0 && length === size
    const key = 'block/' + sha
    const hit = complete ? await cache?.get(key) : undefined
    if (hit) {
      active = hit
      if (hit.status === 200 && hit.body && Number(hit.headers.get('content-length')) === length) {
        const data = await hit.arrayBuffer().catch(() => undefined)
        if (data?.byteLength === length) {
          index++
          return new Uint8Array(data)
        }
      } else void hit.body?.cancel().catch(() => {})
    }
    if (cancelled) return
    active = (await store.get(blobKey(sha), complete ? undefined : { offset, length }))?.body
    if (!active?.body) throw new HttpError(503, 'Missing artifact block')
    if (cancelled) {
      await active.body.cancel()
      return
    }
    const bytes = new Uint8Array(await active.arrayBuffer())
    if (bytes.length !== length) throw new HttpError(503, 'Incomplete artifact block')
    if (cache && complete && !cancelled)
      cache.put(key, new Response(bytes, { headers: { 'content-length': String(size) } }))
    index++
    return bytes
  }
  let first = await open()
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const block = first ?? (await open())
          first = undefined
          if (!block || cancelled) return
          controller.enqueue(block)
          if (index * blockSize >= end) controller.close()
        },
        async cancel(reason) {
          cancelled = true
          first = undefined
          await active?.body?.cancel(reason).catch(() => {})
        },
      },
      { highWaterMark: 0 },
    ),
  )
}
