import { HttpError, type Registry } from '../contract'
import { type Artifact, bodyChunks, type Source } from './files'

const utf8 = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const bad = () => new HttpError(400, 'Invalid multipart upload')
const tooLarge = () => new HttpError(413, 'Multipart metadata exceeds limit')
const endHeaders = utf8.encode('\r\n\r\n')
const crlf = '\r\n'

function decode(bytes: Uint8Array) {
  try {
    return decoder.decode(bytes)
  } catch {
    throw bad()
  }
}

// Keep the possible prefix of the next delimiter across chunk boundaries.
// A delimiter inside binary content only counts with a valid two-byte suffix.
class MultipartReader {
  private buf: Uint8Array = new Uint8Array(0)
  private head = 0
  private tail = 0
  private done = false
  constructor(private input: AsyncIterator<Uint8Array>) {}

  private available() {
    return this.tail - this.head
  }

  private append(chunk: Uint8Array) {
    if (chunk.length === 0) return
    const live = this.available()
    if (live === 0 && chunk.length >= this.buf.length) {
      this.buf = chunk
      this.head = 0
      this.tail = chunk.length
      return
    }
    if (this.tail + chunk.length > this.buf.length) {
      if (live + chunk.length <= this.buf.length) {
        this.buf.copyWithin(0, this.head, this.tail)
        this.head = 0
        this.tail = live
      } else {
        const nextCap = Math.max(live + chunk.length, Math.max(256, this.buf.length * 2))
        const grown = new Uint8Array(nextCap)
        if (live > 0) grown.set(this.buf.subarray(this.head, this.tail), 0)
        this.buf = grown
        this.head = 0
        this.tail = live
      }
    }
    this.buf.set(chunk, this.tail)
    this.tail += chunk.length
  }

  private async fill(min: number) {
    while (this.available() < min && !this.done) {
      const part = await this.input.next()
      if (part.done) {
        this.done = true
        break
      }
      this.append(part.value)
    }
  }

  async take(n: number) {
    await this.fill(n)
    if (this.available() < n) throw bad()
    const data = this.buf.slice(this.head, this.head + n)
    this.head += n
    if (this.head === this.tail) {
      this.head = 0
      this.tail = 0
    }
    return decode(data)
  }

  async *until(marker: Uint8Array, checkSuffix = false) {
    const lookahead = marker.length + (checkSuffix ? 2 : 0)
    while (true) {
      await this.fill(lookahead)
      const data = this.buf.subarray(this.head, this.tail)
      if (data.length < lookahead) throw bad()
      let i = data.indexOf(marker[0])
      while (i >= 0 && i + lookahead <= data.length) {
        const end = i + marker.length
        if (
          (!checkSuffix ||
            (data[end] === 13 && data[end + 1] === 10) ||
            (data[end] === 45 && data[end + 1] === 45)) &&
          marker.every((b, j) => data[i + j] === b)
        ) {
          const out = i ? data.slice(0, i) : null
          this.head += end
          if (this.head === this.tail) {
            this.head = 0
            this.tail = 0
          }
          if (out) yield out
          return
        }
        i = data.indexOf(marker[0], i + 1)
      }
      const offset = i < 0 ? data.length : i
      const out = offset > 0 ? data.slice(0, offset) : null
      this.head += offset
      if (this.head === this.tail) {
        this.head = 0
        this.tail = 0
      }
      if (out) yield out
    }
  }

  async finish() {
    await this.fill(3)
    const live = this.buf.subarray(this.head, this.tail)
    if (!this.done || (live.length && decode(live) !== crlf)) throw bad()
  }
}

async function limitedText(source: Source, limit: number) {
  let bytes = new Uint8Array(Math.min(1024, limit))
  let size = 0
  for await (const chunk of source) {
    const end = size + chunk.length
    if (end > limit) throw tooLarge()
    if (end > bytes.length) {
      const grown = new Uint8Array(Math.min(limit, Math.max(end, bytes.length * 2)))
      grown.set(bytes)
      bytes = grown
    }
    bytes.set(chunk, size)
    size = end
  }
  return { value: decode(bytes.subarray(0, size)), size }
}

function disposition(headers: string) {
  const lines = headers.split(crlf)
  for (const line of lines) {
    if (line.includes('\r') || line.includes('\n')) throw bad()
  }
  const fields = lines.filter((line) => /^content-disposition:/i.test(line))
  if (fields.length !== 1) throw bad()
  const [kind, ...params] = fields[0].split(';')
  if (!/^content-disposition:\s*form-data\s*$/i.test(kind)) throw bad()
  const values = new Map<string, string>()
  for (const param of params) {
    const pair = /^\s*([a-zA-Z0-9_*-]+)\s*=\s*(?:"([^"\r\n]*)"|([^\s"]+))\s*$/.exec(param)
    if (!pair) throw bad()
    const key = pair[1].toLowerCase()
    if (values.has(key)) throw bad()
    values.set(key, pair[2] ?? pair[3])
  }
  return { name: values.get('name'), filename: values.get('filename') }
}

export async function readMultipart(request: Request, registry: Registry, format: 'pypi' | 'nuget') {
  const type = request.headers.get('content-type') ?? ''
  const match = /^multipart\/form-data\s*;\s*boundary\s*=\s*(?:"([^"]+)"|([^\s;]+))\s*$/i.exec(type)
  const token = match?.[1] ?? match?.[2]
  if (!token || !/^[A-Za-z0-9'()+_,./:=?-]{1,70}$/.test(token)) throw bad()
  const marker = utf8.encode(crlf + '--' + token)
  const chunks = bodyChunks(request, registry.uploadLimit)
  const reader = new MultipartReader(chunks)
  const form = new FormData()
  let file: { name: string; data: Artifact } | undefined
  let budget = 1024 * 1024
  let count = 0
  try {
    if ((await reader.take(2 + token.length)) !== '--' + token) throw bad()
    while (true) {
      const suffix = await reader.take(2)
      if (suffix === '--') break
      if (suffix !== crlf) throw bad()
      if (++count > 512) throw tooLarge()
      const header = await limitedText(reader.until(endHeaders), Math.min(budget, 16 * 1024))
      budget -= header.size
      const { name, filename } = disposition(header.value)
      const body = reader.until(marker, true)
      if (filename !== undefined || (format === 'nuget' && name === 'package')) {
        if (file || (format === 'pypi' && (name !== 'content' || !filename))) throw bad()
        file = { name: filename ?? '', data: await registry.ingest(body) }
      } else {
        if (
          !name ||
          name === 'content' ||
          (form.has(name) && ['name', 'version', ':action', 'sha256_digest'].includes(name))
        )
          throw bad()
        const field = await limitedText(body, budget)
        budget -= field.size
        form.append(name, field.value)
      }
    }
    await reader.finish()
    if (!file) throw new HttpError(400, 'Missing package file')
    return { form, file }
  } finally {
    await chunks.return(undefined)
  }
}
