import { Predicate } from 'effect'
import { HttpError } from '../../contract.ts'
import { decodeUtf8, parseSafeJson } from './http.ts'
import { defaultUnpackedBytes } from '../../core/limits'
export const MAX_UNPACKED_BYTES = defaultUnpackedBytes
export const MAX_TAR_ENTRIES = 10_000
export const MAX_PACKAGE_JSON_BYTES = 1 * 1024 * 1024 // 1 MiB
export const MAX_PAX_HEADER_BYTES = 64 * 1024

const TAR_BLOCK_SIZE = 512
const ASCII_DECODER = new TextDecoder('utf-8', { fatal: false })

export interface TarballLimits {
  readonly maxUnpackedBytes?: number
  readonly maxEntries?: number
}

export class TarStreamValidator {
  private readonly maxUnpackedBytes: number
  private readonly maxEntries: number
  private decompressedBytes = 0
  private headerBuf = new Uint8Array(TAR_BLOCK_SIZE)
  private headerOffset = 0
  private mode: 'header' | 'data' | 'padding' = 'header'
  private dataRemaining = 0
  private paddingRemaining = 0
  private captureKind: 'none' | 'package-json' | 'pax' | 'gnu-long-name' | 'gnu-long-link' = 'none'
  private captureChunks: Uint8Array[] = []
  private captureSize = 0
  private captureLimit = 0

  private nextPaxPath: string | null = null
  private nextPaxLinkpath: string | null = null
  private nextPaxSize: number | null = null
  private nextGnuLongName: string | null = null
  private nextGnuLongLink: string | null = null

  private zeroBlocks = 0
  private topDir: string | null = null
  private packageJsonRaw: Uint8Array | null = null
  private entryCount = 0
  private readonly symlinks = new Set<string>()

  fileCount = 0
  unpackedSize = 0
  hasBindingGyp = false
  hasShrinkwrap = false

  constructor(limits?: TarballLimits) {
    this.maxUnpackedBytes = limits?.maxUnpackedBytes ?? MAX_UNPACKED_BYTES
    this.maxEntries = limits?.maxEntries ?? MAX_TAR_ENTRIES
  }

  push(chunk: Uint8Array): void {
    this.decompressedBytes += chunk.byteLength
    if (this.decompressedBytes > this.maxUnpackedBytes) {
      throw new HttpError(413, 'Decompressed tarball exceeds maximum allowed size')
    }

    let pos = 0
    while (pos < chunk.byteLength) {
      if (this.mode === 'header') {
        const take = Math.min(TAR_BLOCK_SIZE - this.headerOffset, chunk.byteLength - pos)
        this.headerBuf.set(chunk.subarray(pos, pos + take), this.headerOffset)
        this.headerOffset += take
        pos += take
        if (this.headerOffset === TAR_BLOCK_SIZE) {
          this.headerOffset = 0
          this.processHeader(this.headerBuf)
        }
      } else if (this.mode === 'data') {
        const take = Math.min(this.dataRemaining, chunk.byteLength - pos)
        if (this.captureKind !== 'none') {
          this.captureSize += take
          if (this.captureSize > this.captureLimit) {
            throw new HttpError(400, 'Tarball metadata entry exceeds size limit')
          }
          this.captureChunks.push(chunk.slice(pos, pos + take))
        }
        this.dataRemaining -= take
        pos += take
        if (this.dataRemaining === 0) {
          this.finishCapture()
          this.mode = this.paddingRemaining > 0 ? 'padding' : 'header'
        }
      } else {
        const take = Math.min(this.paddingRemaining, chunk.byteLength - pos)
        this.paddingRemaining -= take
        pos += take
        if (this.paddingRemaining === 0) this.mode = 'header'
      }
    }
  }

  finish(expectedName: string, expectedVersion: string): Record<string, unknown> {
    if (this.mode !== 'header' || this.headerOffset !== 0) {
      throw new HttpError(400, 'Truncated tarball archive')
    }
    if (!this.packageJsonRaw) {
      throw new HttpError(400, 'Tarball must contain a top-level package.json')
    }
    const pkgJson = parseSafeJson(decodeUtf8(this.packageJsonRaw))
    if (!Predicate.isObject(pkgJson)) {
      throw new HttpError(400, 'Tarball package.json must be a JSON object')
    }
    if (pkgJson.name !== expectedName || pkgJson.version !== expectedVersion) {
      throw new HttpError(400, 'Tarball package.json name or version does not match published manifest')
    }
    return pkgJson as Record<string, unknown>
  }

  private processHeader(block: Uint8Array): void {
    if (isAllZero(block)) {
      this.zeroBlocks++
      return
    }
    if (this.zeroBlocks >= 2) {
      throw new HttpError(400, 'Unexpected data after tar end-of-archive marker')
    }
    this.zeroBlocks = 0

    if (!verifyTarChecksum(block)) {
      throw new HttpError(400, 'Invalid tar header checksum')
    }

    const typeCode = block[156]!
    const typeFlag = typeCode === 0 ? '0' : String.fromCharCode(typeCode)
    const headerSize = parseTarSize(block.subarray(124, 136))
    const isMetaHeader = typeFlag === 'x' || typeFlag === 'g' || typeFlag === 'L' || typeFlag === 'K'
    const size = this.nextPaxSize !== null && !isMetaHeader ? this.nextPaxSize : headerSize

    if (!Number.isSafeInteger(size) || size < 0) {
      throw new HttpError(400, 'Invalid tar entry size')
    }
    if (size > this.maxUnpackedBytes) {
      throw new HttpError(413, 'Decompressed tarball exceeds maximum allowed size')
    }

    const pad = (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE
    if (typeFlag === 'g') {
      throw new HttpError(400, 'Global PAX headers are not supported in tarballs')
    }
    if (typeFlag === 'x') {
      this.startData(size, pad, 'pax', MAX_PAX_HEADER_BYTES)
      return
    }
    if (typeFlag === 'L' || typeFlag === 'K') {
      this.startData(size, pad, typeFlag === 'L' ? 'gnu-long-name' : 'gnu-long-link', MAX_PAX_HEADER_BYTES)
      return
    }
    if (typeFlag !== '0' && typeFlag !== '7' && typeFlag !== '5' && typeFlag !== '1' && typeFlag !== '2') {
      throw new HttpError(400, 'Tarball contains forbidden special file type')
    }

    this.entryCount++
    if (this.entryCount > this.maxEntries) {
      throw new HttpError(400, 'Tarball exceeds maximum allowed file count')
    }

    const rawName = this.nextPaxPath ?? this.nextGnuLongName ?? readUstarPath(block)
    const rawLink = this.nextPaxLinkpath ?? this.nextGnuLongLink ?? readNullTerminated(block, 157, 100)
    this.nextPaxPath = this.nextPaxLinkpath = this.nextGnuLongName = this.nextGnuLongLink = null
    this.nextPaxSize = null

    if (typeFlag === '5' && (rawName === '.' || rawName === './')) {
      this.startData(size, pad, 'none', 0)
      return
    }

    const normalized = validateEntryPath(rawName)
    const slash = normalized.indexOf('/')
    const dir = slash > 0 ? normalized.slice(0, slash) : normalized
    if (this.topDir === null) this.topDir = dir
    else if (this.topDir !== dir) {
      throw new HttpError(400, 'Tarball must contain a single top-level directory')
    }

    checkNoParentSymlink(normalized, this.symlinks)
    if (typeFlag === '1' || typeFlag === '2') {
      const resolved = validateLinkTarget(normalized, rawLink, this.topDir, typeFlag === '1')
      checkNoParentSymlink(resolved, this.symlinks)
      if (this.symlinks.has(resolved)) {
        throw new HttpError(400, 'Tarball contains chained symlink target')
      }
      if (typeFlag === '2') this.symlinks.add(normalized)
    }

    let capture: 'none' | 'package-json' = 'none'
    if (typeFlag === '0' || typeFlag === '7') {
      this.fileCount++
      this.unpackedSize += size
      if (slash <= 0 || slash === normalized.length - 1) {
        throw new HttpError(400, 'Tarball files must be inside a single top-level directory')
      }

      const rel = normalized.slice(slash + 1)
      if (rel === 'package.json') {
        if (this.packageJsonRaw !== null) {
          throw new HttpError(400, 'Tarball contains duplicate top-level package.json')
        }
        capture = 'package-json'
      } else if (rel === 'binding.gyp') {
        this.hasBindingGyp = true
      } else if (rel === 'npm-shrinkwrap.json') {
        this.hasShrinkwrap = true
      }
    }

    this.startData(size, pad, capture, MAX_PACKAGE_JSON_BYTES)
  }

  private startData(
    size: number,
    pad: number,
    capture: 'none' | 'package-json' | 'pax' | 'gnu-long-name' | 'gnu-long-link',
    limit: number,
  ): void {
    this.captureKind = capture
    this.captureChunks = []
    this.captureSize = 0
    this.captureLimit = limit
    this.dataRemaining = size
    this.paddingRemaining = pad
    if (size > 0) {
      this.mode = 'data'
    } else {
      this.finishCapture()
      this.mode = pad > 0 ? 'padding' : 'header'
    }
  }

  private finishCapture(): void {
    if (this.captureKind === 'none') return
    const merged = concatChunks(this.captureChunks, this.captureSize)
    const kind = this.captureKind
    this.captureKind = 'none'
    this.captureChunks = []
    this.captureSize = 0

    if (kind === 'package-json') {
      this.packageJsonRaw = merged
    } else if (kind === 'gnu-long-name') {
      this.nextGnuLongName = trimTrailingNulls(decodeUtf8(merged))
    } else if (kind === 'gnu-long-link') {
      this.nextGnuLongLink = trimTrailingNulls(decodeUtf8(merged))
    } else if (kind === 'pax') {
      const records = parsePaxHeader(merged)
      if (records.path !== undefined) this.nextPaxPath = records.path
      if (records.linkpath !== undefined) this.nextPaxLinkpath = records.linkpath
      if (records.size !== undefined) {
        const n = Number(records.size)
        if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, 'Invalid PAX size attribute')
        this.nextPaxSize = n
      }
    }
  }
}

function isAllZero(block: Uint8Array): boolean {
  for (let i = 0; i < block.length; i++) if (block[i] !== 0) return false
  return true
}

function verifyTarChecksum(block: Uint8Array): boolean {
  const raw = readNullTerminated(block, 148, 8).trim()
  if (!/^[0-7]+$/.test(raw)) return false
  const expected = Number.parseInt(raw, 8)
  let unsignedSum = 0
  let signedSum = 0
  for (let i = 0; i < TAR_BLOCK_SIZE; i++) {
    const b = i >= 148 && i < 156 ? 0x20 : block[i]!
    unsignedSum += b
    signedSum += b < 128 ? b : b - 256
  }
  return expected === unsignedSum || expected === signedSum
}

function parseTarSize(field: Uint8Array): number {
  if ((field[0]! & 0x80) !== 0) {
    if ((field[0]! & 0x40) !== 0) throw new HttpError(400, 'Invalid negative tar size')
    let val = field[0]! & 0x7f
    for (let i = 1; i < field.length; i++) {
      val = val * 256 + field[i]!
      if (!Number.isSafeInteger(val)) throw new HttpError(400, 'Tar entry size overflow')
    }
    return val
  }
  const str = ASCII_DECODER.decode(field).replace(/\0.*$/, '').trim()
  if (str.length === 0) return 0
  if (!/^[0-7]+$/.test(str)) throw new HttpError(400, 'Invalid octal size in tar header')
  return Number.parseInt(str, 8)
}

function readNullTerminated(block: Uint8Array, offset: number, length: number): string {
  let end = offset
  const max = offset + length
  while (end < max && block[end] !== 0) end++
  return ASCII_DECODER.decode(block.subarray(offset, end))
}

function readUstarPath(block: Uint8Array): string {
  const name = readNullTerminated(block, 0, 100)
  const magic = readNullTerminated(block, 257, 6)
  if (magic === 'ustar' || magic === 'ustar ') {
    const prefix = readNullTerminated(block, 345, 155)
    if (prefix.length > 0) return `${prefix}/${name}`
  }
  return name
}

function validateEntryPath(rawPath: string): string {
  if (rawPath.length === 0 || /\p{Cc}/u.test(rawPath) || rawPath.includes('\\')) {
    throw new HttpError(400, 'Tarball contains invalid entry path')
  }
  let cleaned = rawPath
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2)
  if (cleaned.endsWith('/')) cleaned = cleaned.slice(0, -1)
  if (cleaned.length === 0 || cleaned.startsWith('/') || /^[a-zA-Z]:/.test(cleaned)) {
    throw new HttpError(400, 'Tarball contains unsafe absolute entry path')
  }
  for (const seg of cleaned.split('/')) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      throw new HttpError(400, 'Tarball contains path traversal entry')
    }
  }
  return cleaned
}

function checkNoParentSymlink(path: string, symlinks: ReadonlySet<string>): void {
  if (symlinks.size === 0) return
  let idx = path.indexOf('/')
  while (idx !== -1) {
    if (symlinks.has(path.slice(0, idx))) {
      throw new HttpError(400, 'Tarball entry traverses through a symlink')
    }
    idx = path.indexOf('/', idx + 1)
  }
}

function validateLinkTarget(entryPath: string, target: string, topDir: string, isHardlink: boolean): string {
  if (
    target.length === 0 ||
    /\p{Cc}/u.test(target) ||
    target.includes('\\') ||
    target.startsWith('/') ||
    /^[a-zA-Z]:/.test(target)
  ) {
    throw new HttpError(400, 'Tarball contains unsafe link target')
  }
  const entrySegments = entryPath.split('/')
  const resolved = isHardlink ? [] : entrySegments.slice(0, -1)
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (resolved.length <= 1) throw new HttpError(400, 'Tarball link escapes package root')
      resolved.pop()
    } else {
      resolved.push(seg)
    }
  }
  if (resolved.length === 0 || resolved[0] !== topDir) {
    throw new HttpError(400, 'Tarball link escapes package root')
  }
  return resolved.join('/')
}

function parsePaxHeader(data: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {}
  let pos = 0
  while (pos < data.byteLength) {
    let space = pos
    while (space < data.byteLength && data[space] !== 0x20) space++
    if (space >= data.byteLength || space === pos) {
      throw new HttpError(400, 'Malformed PAX header record')
    }
    const lenStr = ASCII_DECODER.decode(data.subarray(pos, space))
    if (!/^[0-9]+$/.test(lenStr)) {
      throw new HttpError(400, 'Malformed PAX record length')
    }
    const len = Number.parseInt(lenStr, 10)
    if (!Number.isSafeInteger(len) || len <= space - pos + 1 || pos + len > data.byteLength) {
      throw new HttpError(400, 'Invalid PAX record bounds')
    }
    const recordEnd = pos + len
    if (data[recordEnd - 1] !== 0x0a) {
      throw new HttpError(400, 'PAX record missing trailing newline')
    }
    const record = decodeUtf8(data.subarray(space + 1, recordEnd - 1))
    const eq = record.indexOf('=')
    if (eq <= 0) {
      throw new HttpError(400, 'Malformed PAX key-value record')
    }
    const key = record.slice(0, eq)
    if (key === 'path' || key === 'linkpath' || key === 'size') {
      if (Object.hasOwn(out, key)) {
        throw new HttpError(400, 'Duplicate PAX header attribute')
      }
      out[key] = record.slice(eq + 1)
    }
    pos = recordEnd
  }
  return out
}

function trimTrailingNulls(str: string): string {
  let end = str.length
  while (end > 0 && str.charCodeAt(end - 1) === 0) end--
  return str.slice(0, end)
}

function concatChunks(chunks: readonly Uint8Array[], totalSize: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!
  const out = new Uint8Array(totalSize)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}
