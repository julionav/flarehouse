import { HttpError, type Registry } from '../../contract'
import { bodyChunks, type Artifact } from '../../core/files'
import { decodeBase64, parseSafeJson, readBoundedJson } from './http'

const maxEnvelope = 4 * 1024 * 1024
const fastPath = 2 * 1024 * 1024
const invalid = () => new HttpError(400, 'Invalid npm publish JSON')

// Separate JSON string fragments from punctuation. Leave the actual grammar and
// property checks to the same JSON.parse and Schema decoder used by small requests.
// Never split a JSON escape sequence between fragments, including a split \\uXXXX.
function* tokens(input: string, state: { tail: string }) {
  const text = state.tail + input
  state.tail = ''
  let start = 0
  const special = /["\\]/g
  for (let match = special.exec(text); match; match = special.exec(text)) {
    const pos = match.index
    if (match[0] === '\\') {
      const end = pos + (text[pos + 1] === 'u' ? 6 : 2)
      if (end > text.length) {
        state.tail = text.slice(pos)
        if (pos > start) yield text.slice(start, pos)
        return
      }
      special.lastIndex = end
    } else {
      if (pos > start) yield text.slice(start, pos)
      yield '"'
      start = pos + 1
    }
  }
  if (start < text.length) yield text.slice(start)
}

function unescapeString(raw: string): string {
  if (!raw.includes('\\')) return raw
  try {
    return JSON.parse('"' + raw + '"') as string
  } catch {
    throw invalid()
  }
}

export async function readPublish(
  request: Request,
  registry: Registry,
): Promise<{
  raw: unknown
  file?: Artifact
  marker?: string
}> {
  const length = request.headers.get('content-length')
  if (length !== null && Number(length) <= fastPath) {
    return { raw: await readBoundedJson(request, Math.min(fastPath, registry.uploadLimit)) }
  }
  const marker = crypto.randomUUID()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let json = ''
  let found = false
  let quoted = false
  let capture = false
  let depth = 0
  let attachments = false
  let word = ''
  let key = ''
  let colon = false
  let carry = ''
  const state = { tail: '' }
  const append = (fragment: string) => {
    if (json.length + fragment.length > maxEnvelope)
      throw new HttpError(413, 'npm publish metadata exceeds its budget')
    json += fragment
  }
  function* scan(input: string) {
    for (const part of tokens(input, state)) {
      if (part === '"') {
        if (!quoted) {
          capture = attachments && depth === 3 && colon && key === 'data'
          if (capture) {
            if (found) throw new HttpError(400, 'Exactly one tarball attachment is required')
            found = true
            append('"' + marker + '"')
          } else append('"')
          word = ''
          colon = false
        } else if (capture) {
          if (carry.length) yield decodeBase64(carry, registry.uploadLimit)
          carry = ''
          key = ''
          capture = false
        } else {
          append('"')
          key = word.length < 90 ? unescapeString(word) : ''
        }
        quoted = !quoted
      } else if (capture) {
        const text = unescapeString(part)
        if (/\p{Cc}/u.test(part)) throw invalid()
        carry += text.replace(/[ \t\n\r]/g, '')
        // Retain the last quartet for strict padding validation. Don't accept
        // independently padded chunks concatenated as one attachment.
        if (carry.length >= 16384) {
          const take = Math.floor((carry.length - 1) / 4) * 4
          const body = carry.slice(0, take)
          if (body.includes('=')) throw new HttpError(400, 'Invalid base64 padding')
          yield decodeBase64(body, registry.uploadLimit)
          carry = carry.slice(take)
        }
      } else {
        append(part)
        if (quoted) {
          if (word.length < 90) word += part.slice(0, 90)
          continue
        }
        for (const ch of part) {
          if (ch === ':') colon = true
          else if (ch === '{' || ch === '[') {
            if (depth === 1 && ch === '{' && key === '_attachments' && colon) attachments = true
            depth++
            colon = false
          } else if (ch === '}' || ch === ']') {
            if (--depth < 2) attachments = false
            colon = false
          } else if (ch === ',') colon = false
        }
      }
    }
  }
  function decode(part?: Uint8Array) {
    try {
      return decoder.decode(part, { stream: part !== undefined })
    } catch {
      throw invalid()
    }
  }
  async function* extract() {
    for await (const bytes of bodyChunks(request, registry.uploadLimit)) {
      for (let pos = 0; pos < bytes.length; pos += 65536)
        yield* scan(decode(bytes.subarray(pos, pos + 65536)))
    }
    yield* scan(decode())
    if (quoted || state.tail || depth !== 0) throw invalid()
  }
  const file = await registry.ingest(extract())
  const raw = parseSafeJson(json)
  if (!found) return { raw }
  if (!file.byteLength) throw new HttpError(400, 'Empty tarball attachment')
  return { raw, file, marker }
}
