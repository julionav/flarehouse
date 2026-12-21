import { createHash } from 'node:crypto'
import { HttpError } from '../contract'
import { discardTemporary, type Store } from '../storage/store'
import { checkLength, hex, readBytes } from './http'
import { blockSize } from './limits'

export const blobKey = (sha: string) => 'blobs/sha256/' + sha
export type Artifact = Uint8Array | StagedFile
export type Source = AsyncIterable<Uint8Array>
type Block = { key: string; size: number; digest: string }

// Use the incoming stream's actual byte count even if Content-Length is absent or wrong.
export async function* bodyChunks(
  request: Pick<Request, 'body' | 'headers'>,
  max: number,
): AsyncGenerator<Uint8Array> {
  checkLength(request, max)
  if (!request.body) {
    if (Number(request.headers.get('content-length')) > 0)
      throw new HttpError(400, 'Content-Length does not match body')
    return
  }
  const reader = request.body.getReader()
  let done = false
  let total = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) {
        done = true
        break
      }
      total += part.value.byteLength
      if (total > max) throw new HttpError(413, 'Request exceeds upload budget')
      if (part.value.byteLength) yield part.value
    }
    const declared = request.headers.get('content-length')
    if (declared !== null && total !== Number(declared))
      throw new HttpError(400, 'Content-Length does not match body')
  } finally {
    if (!done) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export async function* bytesOf(data: Artifact, offset = 0, length = data.byteLength - offset) {
  if (offset < 0 || length < 0 || offset + length > data.byteLength)
    throw new HttpError(400, 'Invalid file interval')
  if (length === 0) return
  if (data instanceof Uint8Array) yield data.subarray(offset, offset + length)
  else yield* data.chunks(offset, length)
}

export async function sliceBytes(data: Artifact, start: number, length: number) {
  if (data instanceof Uint8Array) return data.subarray(start, start + length)
  const output = new Uint8Array(length)
  let pos = 0
  for await (const chunk of bytesOf(data, start, length)) {
    output.set(chunk, pos)
    pos += chunk.length
  }
  return output
}

export async function sha256Of(data: Artifact) {
  return data instanceof Uint8Array ? hex('SHA-256', data) : data.sha256
}

async function readBlock(store: Store, part: Block, offset = 0, length = part.size) {
  const item = await store.get(
    part.key,
    offset === 0 && length === part.size ? undefined : { offset, length },
  )
  if (!item) throw new HttpError(503, 'Missing temporary upload data')
  const bytes = new Uint8Array(await item.body.arrayBuffer())
  if (bytes.length !== length) throw new HttpError(503, 'Incomplete temporary upload data')
  return bytes
}

// Staged files are internal capabilities. Only the creating request can commit one.
export class StagedFile {
  constructor(
    readonly scope: UploadScope,
    readonly byteLength: number,
    readonly sha256: string,
    private readonly blocks: Block[],
    readonly hashes: ReadonlyMap<string, Uint8Array<ArrayBuffer>> = new Map(),
  ) {}
  get layout() {
    return { blockSize, digests: this.blocks.map((b) => b.digest) }
  }
  async *chunks(offset: number, length: number) {
    const end = offset + length
    for (let i = Math.floor(offset / blockSize); i * blockSize < end; i++) {
      const part = this.blocks[i]
      const start = Math.max(0, offset - i * blockSize)
      yield await readBlock(this.scope.store, part, start, Math.min(end - i * blockSize, part.size) - start)
    }
  }
  async persist() {
    const store = this.scope.store
    const unique = new Map(this.blocks.map((part) => [part.digest, part]))
    for (const part of unique.values()) {
      const data = await readBlock(store, part)
      if ((await hex('SHA-256', data)) !== part.digest)
        throw new HttpError(503, 'Temporary upload integrity failure')
      await store.put(blobKey(part.digest), data, null)
    }
  }
}

export class UploadScope {
  private readonly pending = new Set<string>()
  constructor(
    readonly store: Store,
    readonly limit: number,
    private readonly canStage: boolean,
    private readonly format: string,
  ) {}

  // Small files need no scratch storage. A larger upload keeps only one block under
  // construction and stores previous blocks outside the package namespace.
  async ingest(input: Request | Source, limit = this.limit): Promise<Artifact> {
    if (!this.canStage) throw new HttpError(403, 'Publish permission required')
    const max = Math.min(limit, this.limit)
    if (max < 0) throw new HttpError(413, 'Upload exceeds budget')
    if (input instanceof Request) {
      const declared = input.headers.get('content-length')
      if (declared !== null && Number(declared) <= blockSize) {
        return readBytes(input, Math.min(blockSize, max))
      }
    }
    const stream = input instanceof Request ? bodyChunks(input, max) : input
    const parts: Block[] = []
    const hash = createHash('sha256')
    const extra =
      this.format === 'npm' ? ['sha1', 'sha512'] : this.format === 'maven' ? ['sha1', 'sha512', 'md5'] : []
    const more = extra.map((name) => ({ name, hash: createHash(name) }))
    let block = new Uint8Array(Math.min(64 * 1024, max))
    let used = 0
    let total = 0
    const flush = async () => {
      const bytes = block.subarray(0, used)
      hash.update(bytes)
      for (const other of more) other.hash.update(bytes)
      const digest = await hex('SHA-256', bytes)
      const key = 'uploads/staging/' + crypto.randomUUID()
      if (!(await this.store.put(key, bytes, null))) throw new HttpError(503, 'Temporary write conflict')
      this.pending.add(key)
      parts.push({ key, digest, size: used })
      used = 0
    }
    for await (const value of stream) {
      total += value.length
      if (total > max) throw new HttpError(413, 'Upload exceeds budget')
      let pos = 0
      while (pos < value.length) {
        if (used === blockSize) await flush()
        const take = Math.min(value.length - pos, blockSize - used)
        if (used + take > block.length) {
          const next = new Uint8Array(Math.min(blockSize, Math.max(used + take, block.length * 2)))
          next.set(block.subarray(0, used))
          block = next
        }
        block.set(value.subarray(pos, pos + take), used)
        used += take
        pos += take
      }
    }
    if (!parts.length) return block.subarray(0, used)
    if (used) await flush()
    return new StagedFile(
      this,
      total,
      hash.digest('hex'),
      parts,
      new Map(more.map((other) => [other.name, new Uint8Array(other.hash.digest())])),
    )
  }
  async dispose() {
    // Failed cleanup is covered by the uploads/ lifecycle rule. A settled commit
    // must never turn into an apparent failure just because scratch cleanup failed.
    if (!this.pending.size) return
    await discardTemporary(this.store, [...this.pending])
    this.pending.clear()
  }
}
