import { Gunzip } from 'fflate'
import { type Artifact, bytesOf, sliceBytes } from '../../core/files'
import { HttpError } from '../../contract'

const MAX_ENTRIES = 10_000
const MAX_CARGO_TOML_BYTES = 1024 * 1024
const BLOCK_SIZE = 512

const utf8 = new TextDecoder('utf-8', { fatal: false })

function readAscii(buf: Uint8Array, start: number, len: number): string {
  let end = start
  const limit = start + len
  while (end < limit && buf[end] !== 0) end++
  return utf8.decode(buf.subarray(start, end))
}

function parseOctalOrBase256(buf: Uint8Array, start: number, len: number): number {
  const first = buf[start]
  if ((first & 0x80) !== 0) {
    let val = first & 0x7f
    if ((first & 0x40) !== 0) throw new HttpError(400, 'Invalid negative tar size')
    for (let i = 1; i < len; i++) {
      val = val * 256 + buf[start + i]
      if (!Number.isSafeInteger(val)) throw new HttpError(400, 'Tar entry size overflow')
    }
    return val
  }
  const text = readAscii(buf, start, len).trim()
  if (text.length === 0) return 0
  if (!/^[0-7]+$/.test(text)) throw new HttpError(400, 'Invalid tar header number')
  const val = Number.parseInt(text, 8)
  if (!Number.isSafeInteger(val) || val < 0) throw new HttpError(400, 'Invalid tar header number')
  return val
}

function verifyChecksum(header: Uint8Array): boolean {
  const stored = parseOctalOrBase256(header, 148, 8)
  let unsignedSum = 0
  let signedSum = 0
  for (let i = 0; i < BLOCK_SIZE; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : header[i]
    unsignedSum += byte
    signedSum += byte > 127 ? byte - 256 : byte
  }
  return stored === unsignedSum || stored === signedSum
}

function isZeroBlock(block: Uint8Array): boolean {
  for (let i = 0; i < BLOCK_SIZE; i++) {
    if (block[i] !== 0) return false
  }
  return true
}

function parsePaxRecords(data: Uint8Array): Map<string, string> {
  const records = new Map<string, string>()
  const text = utf8.decode(data)
  let offset = 0
  while (offset < text.length) {
    const sp = text.indexOf(' ', offset)
    if (sp < 0) break
    const len = Number.parseInt(text.slice(offset, sp), 10)
    if (!Number.isFinite(len) || len <= 0) break
    const end = offset + len
    if (end > text.length) break
    const record = text.slice(sp + 1, end).replace(/\n$/, '')
    const eq = record.indexOf('=')
    if (eq > 0) {
      records.set(record.slice(0, eq), record.slice(eq + 1))
    }
    offset = end
  }
  return records
}

function validateTarPath(rawPath: string, expectedPrefix: string): string {
  const cleaned = rawPath.startsWith('./') ? rawPath.slice(2) : rawPath
  if (cleaned.length === 0 || cleaned.startsWith('/') || cleaned.includes('\\') || cleaned.includes('\0')) {
    throw new HttpError(400, 'Invalid path in crate archive')
  }
  const parts = cleaned.replace(/\/+$/, '').split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      throw new HttpError(400, 'Path traversal in crate archive')
    }
  }
  if (parts[0].toLowerCase() !== expectedPrefix.toLowerCase()) {
    throw new HttpError(400, 'Crate archive entries must live under <name>-<version>/')
  }
  return parts.join('/')
}

function validateLinkTarget(
  entryPath: string,
  target: string,
  expectedPrefix: string,
  isHardlink: boolean,
): void {
  if (target.length === 0 || target.startsWith('/') || target.includes('\\') || target.includes('\0')) {
    throw new HttpError(400, 'Unsafe link target in crate archive')
  }
  const baseParts = isHardlink ? [] : entryPath.split('/').slice(0, -1)
  const resolved = [...baseParts]
  for (const part of target.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (resolved.length <= 1) throw new HttpError(400, 'Link escapes crate archive root')
      resolved.pop()
    } else {
      resolved.push(part)
    }
  }
  if (resolved.length === 0 || resolved[0].toLowerCase() !== expectedPrefix.toLowerCase()) {
    throw new HttpError(400, 'Link escapes crate archive root')
  }
}

export async function validateCrateArchive(
  gzipBytes: Artifact,
  canonicalName: string,
  version: string,
  unpackedLimit: number,
) {
  const magic = await sliceBytes(gzipBytes, 0, Math.min(2, gzipBytes.byteLength))
  if (gzipBytes.byteLength < 18 || magic[0] !== 0x1f || magic[1] !== 0x8b) {
    throw new HttpError(400, 'Crate archive must be a valid gzip tarball')
  }

  const expectedPrefix = `${canonicalName}-${version}`
  const expectedCargoToml = `${expectedPrefix}/cargo.toml`

  let totalDecompressed = 0
  let entryCount = 0
  let foundCargoToml = false
  let pending = new Uint8Array(0)
  let remainingFileBytes = 0
  let paddingBytes = 0
  let captureKind: 'none' | 'pax' | 'gnu-name' | 'gnu-link' | 'cargo-toml' = 'none'
  let captureChunks: Uint8Array[] = []
  let captureSize = 0
  let paxNext: Map<string, string> | null = null
  let gnuLongName: string | null = null
  let gnuLongLink: string | null = null
  let zeroBlocks = 0
  let fatal: HttpError | null = null

  function finishCapture(): void {
    if (captureKind === 'none') return
    const merged = new Uint8Array(captureSize)
    let off = 0
    for (const chunk of captureChunks) {
      merged.set(chunk, off)
      off += chunk.byteLength
    }
    if (captureKind === 'pax') {
      paxNext = parsePaxRecords(merged)
    } else if (captureKind === 'gnu-name') {
      gnuLongName = readAscii(merged, 0, merged.byteLength)
    } else if (captureKind === 'gnu-link') {
      gnuLongLink = readAscii(merged, 0, merged.byteLength)
    } else if (captureKind === 'cargo-toml') {
      if (merged.byteLength === 0) {
        throw new HttpError(400, 'Empty Cargo.toml in crate archive')
      }
      foundCargoToml = true
    }
    captureKind = 'none'
    captureChunks = []
    captureSize = 0
  }

  function processChunk(chunk: Uint8Array): void {
    if (fatal) return
    totalDecompressed += chunk.byteLength
    if (totalDecompressed > unpackedLimit) {
      throw new HttpError(413, 'Crate archive exceeds decompressed size limit')
    }

    let data: Uint8Array
    if (pending.byteLength > 0) {
      const combined = new Uint8Array(pending.byteLength + chunk.byteLength)
      combined.set(pending, 0)
      combined.set(chunk, pending.byteLength)
      data = combined
      pending = new Uint8Array(0)
    } else {
      data = chunk
    }

    let offset = 0
    while (offset < data.byteLength) {
      if (remainingFileBytes > 0) {
        const take = Math.min(remainingFileBytes, data.byteLength - offset)
        if (captureKind !== 'none') {
          const slice = data.slice(offset, offset + take)
          captureChunks.push(slice)
          captureSize += take
          if (captureSize > MAX_CARGO_TOML_BYTES) {
            throw new HttpError(400, 'Metadata entry in crate archive too large')
          }
        }
        offset += take
        remainingFileBytes -= take
        if (remainingFileBytes === 0) {
          finishCapture()
        }
        continue
      }

      if (paddingBytes > 0) {
        const skip = Math.min(paddingBytes, data.byteLength - offset)
        offset += skip
        paddingBytes -= skip
        continue
      }

      if (data.byteLength - offset < BLOCK_SIZE) {
        pending = data.slice(offset)
        return
      }

      const header = data.subarray(offset, offset + BLOCK_SIZE)
      offset += BLOCK_SIZE

      if (isZeroBlock(header)) {
        zeroBlocks++
        continue
      }
      zeroBlocks = 0

      if (!verifyChecksum(header)) {
        throw new HttpError(400, 'Corrupt tar header checksum in crate archive')
      }

      const typeflag = String.fromCharCode(header[156] || 0x30)
      let size = parseOctalOrBase256(header, 124, 12)
      const nameField = readAscii(header, 0, 100)
      const prefixField = readAscii(header, 345, 155)
      const linkField = readAscii(header, 157, 100)

      if (typeflag === 'x' || typeflag === 'g') {
        remainingFileBytes = size
        paddingBytes = (BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE
        captureKind = typeflag === 'x' ? 'pax' : 'none'
        continue
      }
      if (typeflag === 'L' || typeflag === 'K') {
        remainingFileBytes = size
        paddingBytes = (BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE
        captureKind = typeflag === 'L' ? 'gnu-name' : 'gnu-link'
        continue
      }

      entryCount++
      if (entryCount > MAX_ENTRIES) {
        throw new HttpError(400, 'Too many entries in crate archive')
      }

      let rawPath = prefixField ? `${prefixField}/${nameField}` : nameField
      let rawLink = linkField
      if (gnuLongName !== null) {
        rawPath = gnuLongName
        gnuLongName = null
      }
      if (gnuLongLink !== null) {
        rawLink = gnuLongLink
        gnuLongLink = null
      }
      if (paxNext !== null) {
        const pPath = paxNext.get('path')
        const pLink = paxNext.get('linkpath')
        const pSize = paxNext.get('size')
        if (pPath) rawPath = pPath
        if (pLink) rawLink = pLink
        if (pSize && /^\d+$/.test(pSize)) size = Number(pSize)
        paxNext = null
      }

      if (size > unpackedLimit) {
        throw new HttpError(413, 'Crate archive entry exceeds size limit')
      }

      // Reject device nodes, FIFOs, and unknown special types
      if (typeflag === '3' || typeflag === '4' || typeflag === '6') {
        throw new HttpError(400, 'Disallowed special file in crate archive')
      }

      const normalizedPath = validateTarPath(rawPath, expectedPrefix)
      if (typeflag === '1' || typeflag === '2') {
        validateLinkTarget(normalizedPath, rawLink, expectedPrefix, typeflag === '1')
      }

      remainingFileBytes = size
      paddingBytes = (BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE

      if ((typeflag === '0' || typeflag === '\0') && normalizedPath.toLowerCase() === expectedCargoToml) {
        if (size > MAX_CARGO_TOML_BYTES) {
          throw new HttpError(400, 'Cargo.toml too large')
        }
        captureKind = 'cargo-toml'
      } else {
        captureKind = 'none'
      }
    }
  }

  const gunzip = new Gunzip((chunk) => {
    try {
      processChunk(chunk)
    } catch (err) {
      if (!fatal) {
        fatal = err instanceof HttpError ? err : new HttpError(400, 'Invalid crate gzip archive')
      }
    }
  })

  try {
    // Bound each decompressor input so inflation stops promptly at the expansion limit.
    const CHUNK = 4 * 1024
    let consumed = 0
    for await (const block of bytesOf(gzipBytes)) {
      for (let pos = 0; pos < block.byteLength; pos += CHUNK) {
        if (fatal) throw fatal
        const chunk = block.subarray(pos, pos + CHUNK)
        consumed += chunk.length
        gunzip.push(chunk, consumed === gzipBytes.byteLength)
      }
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    throw new HttpError(400, 'Invalid gzip stream in crate archive')
  }

  if (fatal) throw fatal
  if (remainingFileBytes > 0 || pending.byteLength > 0 || entryCount === 0 || zeroBlocks === 0) {
    if (!foundCargoToml || remainingFileBytes > 0 || entryCount === 0) {
      throw new HttpError(400, 'Truncated or invalid tar archive')
    }
  }
  if (!foundCargoToml) {
    throw new HttpError(400, 'Crate archive missing <name>-<version>/Cargo.toml')
  }
}
