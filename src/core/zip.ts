import { Inflate } from 'fflate'
import { HttpError } from '../contract'
import { type Artifact, sliceBytes } from './files'
import { blockSize, defaultUnpackedBytes } from './limits'

export interface ZipEntry {
  name: string
  compressionMethod: number
  crc32: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
  dataStart: number
}

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LFH_SIG = 0x04034b50
const MAX_COMPRESSION_RATIO = 100
const RATIO_CHECK_MIN_SIZE = 64 * 1024
const INFLATE_CHUNK_SIZE = 4096

const utf8Fatal = new TextDecoder('utf-8', { fatal: true })

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function validateEntryPath(name: string): void {
  if (name.length === 0 || name.length > 512) {
    throw new HttpError(400, 'Invalid archive entry path')
  }
  if (
    /\p{Cc}/u.test(name) ||
    name.includes('\\') ||
    name.startsWith('/') ||
    name.includes('//') ||
    /^[A-Za-z]:/.test(name)
  ) {
    throw new HttpError(400, 'Unsafe archive entry path')
  }
  for (const part of name.split('/')) {
    if (part === '..' || part === '.') {
      throw new HttpError(400, 'Archive path traversal rejected')
    }
  }
}

function findEocd(data: Uint8Array, view: DataView): number {
  if (data.byteLength < 22) throw new HttpError(400, 'Invalid ZIP archive')
  const minOffset = Math.max(0, data.byteLength - 22 - 65535)
  for (let pos = data.byteLength - 22; pos >= minOffset; pos--) {
    if (view.getUint32(pos, true) === EOCD_SIG) {
      const commentLen = view.getUint16(pos + 20, true)
      if (pos + 22 + commentLen === data.byteLength) return pos
    }
  }
  throw new HttpError(400, 'Invalid ZIP archive: missing end of central directory')
}

export async function inspectZip(
  archive: Artifact,
  maxEntries = 2048,
  unpackedLimit = defaultUnpackedBytes,
): Promise<ZipEntry[]> {
  const tailOffset = Math.max(0, archive.byteLength - 65557)
  const tail = await sliceBytes(archive, tailOffset, archive.byteLength - tailOffset)
  const footer = new DataView(tail.buffer, tail.byteOffset, tail.byteLength)
  const eocdOffset = findEocd(tail, footer)
  const diskNumber = footer.getUint16(eocdOffset + 4, true)
  const cdDisk = footer.getUint16(eocdOffset + 6, true)
  if (
    diskNumber !== 0 ||
    cdDisk !== 0 ||
    footer.getUint16(eocdOffset + 8, true) !== footer.getUint16(eocdOffset + 10, true)
  ) {
    throw new HttpError(400, 'Multi-disk ZIP archives are not supported')
  }

  const totalEntries = footer.getUint16(eocdOffset + 10, true)
  const cdSize = footer.getUint32(eocdOffset + 12, true)
  const cdOffset = footer.getUint32(eocdOffset + 16, true)

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new HttpError(400, 'ZIP64 archives are not supported')
  }
  if (totalEntries === 0 || totalEntries > maxEntries) {
    throw new HttpError(400, 'Archive entry count out of allowed range')
  }
  if (cdSize > blockSize) throw new HttpError(413, 'ZIP directory exceeds metadata budget')
  if (cdOffset + cdSize > tailOffset + eocdOffset) {
    throw new HttpError(400, 'Corrupt ZIP central directory bounds')
  }

  const data = await sliceBytes(archive, cdOffset, cdSize)
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const entries: ZipEntry[] = []
  const seenNames = new Set<string>()
  const checks: HeaderCheck[] = []
  let totalCompressed = 0
  let totalUncompressed = 0
  let offset = 0

  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > cdSize) {
      throw new HttpError(400, 'Truncated ZIP central directory entry')
    }
    if (view.getUint32(offset, true) !== CD_SIG) {
      throw new HttpError(400, 'Invalid ZIP central directory signature')
    }

    const flags = view.getUint16(offset + 8, true)
    if ((flags & 0x0041) !== 0) {
      throw new HttpError(400, 'Encrypted ZIP archives are not supported')
    }

    const compressionMethod = view.getUint16(offset + 10, true)
    const entryCrc = view.getUint32(offset + 16, true)
    const compressedSize = view.getUint32(offset + 20, true)
    const uncompressedSize = view.getUint32(offset + 24, true)
    const nameLen = view.getUint16(offset + 28, true)
    const extraLen = view.getUint16(offset + 30, true)
    const commentLen = view.getUint16(offset + 32, true)
    const localHeaderOffset = view.getUint32(offset + 42, true)

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new HttpError(400, 'ZIP64 entries are not supported')
    }

    const headerEnd = offset + 46 + nameLen + extraLen + commentLen
    if (headerEnd > cdSize) {
      throw new HttpError(400, 'Truncated ZIP entry metadata')
    }

    let name: string
    try {
      name = utf8Fatal.decode(data.subarray(offset + 46, offset + 46 + nameLen))
    } catch {
      throw new HttpError(400, 'Invalid UTF-8 filename in ZIP archive')
    }
    validateEntryPath(name)
    // Read the entry type where the originating platform declares POSIX attributes (Unix=3, macOS=19).
    const hostOs = data[offset + 5]
    if (hostOs === 3 || hostOs === 19) {
      const type = view.getUint16(offset + 40, true) & 0xf000
      if (type && type !== 0x8000 && type !== 0x4000)
        throw new HttpError(400, 'Links and devices are unsupported in ZIP files')
    }

    const canonicalName = name.normalize('NFC').toLowerCase()
    if (seenNames.has(canonicalName)) {
      throw new HttpError(400, 'Duplicate entry in ZIP archive')
    }
    seenNames.add(canonicalName)

    if (compressionMethod !== 0 && compressionMethod !== 8) {
      throw new HttpError(400, 'Unsupported ZIP compression method')
    }
    if (compressionMethod === 0 && compressedSize !== uncompressedSize) {
      throw new HttpError(400, 'Corrupt stored ZIP entry size')
    }
    if (compressionMethod === 8 && compressedSize === 0 && uncompressedSize > 0) {
      throw new HttpError(400, 'Invalid compressed ZIP entry size')
    }
    if (
      uncompressedSize > RATIO_CHECK_MIN_SIZE &&
      compressedSize > 0 &&
      uncompressedSize / compressedSize > MAX_COMPRESSION_RATIO
    ) {
      throw new HttpError(413, 'Suspicious archive compression ratio')
    }

    totalCompressed += compressedSize
    totalUncompressed += uncompressedSize
    if (totalUncompressed > unpackedLimit) {
      throw new HttpError(413, 'Archive uncompressed size exceeds limit')
    }
    if (
      totalUncompressed > RATIO_CHECK_MIN_SIZE &&
      totalCompressed > 0 &&
      totalUncompressed / totalCompressed > MAX_COMPRESSION_RATIO
    ) {
      throw new HttpError(413, 'Suspicious archive compression ratio')
    }

    if (localHeaderOffset + 30 + nameLen > cdOffset) {
      throw new HttpError(400, 'Invalid ZIP local header offset')
    }
    const entry = {
      name,
      compressionMethod,
      crc32: entryCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      dataStart: 0,
    }
    entries.push(entry)
    checks.push({ entry, flags, expected: data.subarray(offset + 46, offset + 46 + nameLen) })
    offset = headerEnd
  }
  if (offset !== cdSize) throw new HttpError(400, 'Unexpected ZIP central directory data')
  await checkLocalHeaders(archive, checks, cdOffset)
  return entries
}

type HeaderCheck = { entry: ZipEntry; flags: number; expected: Uint8Array }

// Group nearby local headers into bounded reads, even if the central directory is
// out of order. One storage round trip per entry would be prohibitive for JARs.
async function checkLocalHeaders(archive: Artifact, checks: HeaderCheck[], cdOffset: number) {
  checks.sort((a, b) => a.entry.localHeaderOffset - b.entry.localHeaderOffset)
  let previousEnd = 0
  for (let i = 0; i < checks.length;) {
    const start = checks[i].entry.localHeaderOffset
    let end = start
    let next = i
    while (next < checks.length) {
      const check = checks[next]
      const stop = check.entry.localHeaderOffset + 30 + check.expected.length
      if (stop - start > blockSize) break
      end = Math.max(end, stop)
      next++
    }
    const page = await sliceBytes(archive, start, end - start)
    const view = new DataView(page.buffer, page.byteOffset, page.byteLength)
    for (; i < next; i++) {
      const { entry, flags, expected } = checks[i]
      const { localHeaderOffset, compressionMethod, crc32, compressedSize, uncompressedSize } = entry
      if (localHeaderOffset < previousEnd) throw new HttpError(400, 'Overlapping ZIP entries')
      const at = localHeaderOffset - start
      if (view.getUint32(at, true) !== LFH_SIG)
        throw new HttpError(400, 'Invalid ZIP local file header signature')
      if (
        view.getUint16(at + 26, true) !== expected.length ||
        expected.some((b, j) => b !== page[at + 30 + j]) ||
        view.getUint16(at + 6, true) !== flags ||
        view.getUint16(at + 8, true) !== compressionMethod ||
        (!(flags & 8) &&
          (view.getUint32(at + 14, true) !== crc32 ||
            view.getUint32(at + 18, true) !== compressedSize ||
            view.getUint32(at + 22, true) !== uncompressedSize))
      )
        throw new HttpError(400, 'ZIP local entry does not match the central directory')
      entry.dataStart = localHeaderOffset + 30 + expected.length + view.getUint16(at + 28, true)
      previousEnd = entry.dataStart + compressedSize
      if (previousEnd > cdOffset) throw new HttpError(400, 'ZIP entry payload exceeds archive bounds')
    }
  }
}

export async function extractZipEntry(
  data: Artifact,
  entry: ZipEntry,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  // Only small control files such as the nuspec or go.mod are ever extracted.
  if (entry.uncompressedSize > maxBytes || entry.compressedSize > maxBytes + 128 * 1024) {
    throw new HttpError(413, 'Archive entry exceeds size limit')
  }
  const compressed = await sliceBytes(data, entry.dataStart, entry.compressedSize)

  let output: Uint8Array<ArrayBuffer>
  if (entry.compressionMethod === 0) {
    output = new Uint8Array(compressed)
  } else {
    const chunks: Uint8Array[] = []
    let total = 0
    let overflow = false
    const inflater = new Inflate((chunk) => {
      if (overflow) return
      total += chunk.byteLength
      if (total > maxBytes) {
        overflow = true
        return
      }
      chunks.push(chunk.slice())
    })
    try {
      for (let i = 0; i < compressed.length; i += INFLATE_CHUNK_SIZE) {
        const end = Math.min(i + INFLATE_CHUNK_SIZE, compressed.length)
        inflater.push(compressed.subarray(i, end), end === compressed.length)
        if (overflow) {
          throw new HttpError(413, 'Archive entry exceeds size limit')
        }
      }
      if (compressed.length === 0) {
        inflater.push(new Uint8Array(0), true)
      }
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(400, 'Corrupt deflated ZIP entry')
    }
    if (overflow) throw new HttpError(413, 'Archive entry exceeds size limit')

    output = new Uint8Array(total)
    let pos = 0
    for (const chunk of chunks) {
      output.set(chunk, pos)
      pos += chunk.byteLength
    }
  }

  if (output.byteLength !== entry.uncompressedSize) {
    throw new HttpError(400, 'ZIP entry size mismatch')
  }
  if (crc32(output) !== entry.crc32) {
    throw new HttpError(400, 'ZIP entry CRC mismatch')
  }
  return output
}
