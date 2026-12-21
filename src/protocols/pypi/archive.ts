import { Gunzip } from 'fflate'
import { HttpError } from '../../contract'
import { normalizePackageName, versionToken } from './model'
import { type Artifact, bytesOf } from '../../core/files'
import { extractZipEntry, inspectZip, type ZipEntry } from '../../core/zip'

function validateSafeEntryPath(rawPath: string): string {
  const cleaned = rawPath.startsWith('./') ? rawPath.slice(2) : rawPath
  if (cleaned.length === 0 || cleaned.startsWith('/') || cleaned.includes('\\') || cleaned.includes('\0')) {
    throw new HttpError(400, 'Unsafe path in distribution archive')
  }
  const parts = cleaned.replace(/\/+$/, '').split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      throw new HttpError(400, 'Path traversal in distribution archive')
    }
  }
  return parts.join('/')
}

const MAX_ENTRIES = 10_000
const MAX_METADATA_BYTES = 1024 * 1024
const TAR_BLOCK = 512

const utf8 = new TextDecoder('utf-8', { fatal: false })

export interface InspectedArchive {
  metadataBytes?: Uint8Array<ArrayBuffer>
  requiresPython?: string
  summary?: string
}

function parseCoreMetadata(
  bytes: Uint8Array,
  expectedCanonicalName: string,
  expectedVersion: string,
): { requiresPython?: string; summary?: string } {
  const text = utf8.decode(bytes)
  const sepIdx = text.search(/\r?\n\r?\n/)
  const headerBlock = sepIdx >= 0 ? text.slice(0, sepIdx) : text
  const headers = new Map<string, string>()

  let lastKey: string | null = null
  for (const line of headerBlock.split(/\r?\n/)) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && lastKey) {
      headers.set(lastKey, `${headers.get(lastKey) ?? ''} ${line.trim()}`)
      continue
    }
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    if (!headers.has(key)) headers.set(key, value)
    lastKey = key
  }

  const metaName = headers.get('name')
  const metaVersion = headers.get('version')
  if (!metaName || !metaVersion) {
    throw new HttpError(400, 'Distribution metadata missing Name or Version')
  }
  if (normalizePackageName(metaName) !== expectedCanonicalName) {
    throw new HttpError(400, 'Distribution metadata Name does not match uploaded package')
  }
  if (versionToken(metaVersion) !== versionToken(expectedVersion)) {
    throw new HttpError(400, 'Distribution metadata Version does not match uploaded version')
  }

  const requiresPython = headers.get('requires-python')
  const summary = headers.get('summary')
  return {
    requiresPython: requiresPython && requiresPython.length > 0 ? requiresPython : undefined,
    summary: summary && summary.length > 0 ? summary : undefined,
  }
}

export async function inspectWheelArchive(
  bytes: Artifact,
  canonicalName: string,
  version: string,
  unpackedLimit: number,
): Promise<InspectedArchive> {
  const entries = await inspectZip(bytes, MAX_ENTRIES, unpackedLimit)
  let metadataEntry: ZipEntry | undefined
  let hasWheelFile = false

  for (const entry of entries) {
    const parts = entry.name.split('/')
    if (parts.length !== 2 || !parts[0].endsWith('.dist-info')) continue
    const distInfoStem = parts[0].slice(0, -'.dist-info'.length)
    const dash = distInfoStem.lastIndexOf('-')
    if (dash <= 0) continue
    const distName = distInfoStem.slice(0, dash)
    const distVer = distInfoStem.slice(dash + 1)
    if (normalizePackageName(distName) !== canonicalName || versionToken(distVer) !== versionToken(version)) {
      continue
    }
    if (parts[1] === 'METADATA') metadataEntry = entry
    if (parts[1] === 'WHEEL') hasWheelFile = true
  }

  if (!metadataEntry || !hasWheelFile) {
    throw new HttpError(400, 'Wheel archive missing matching .dist-info/METADATA or WHEEL')
  }

  const metadataBytes = await extractZipEntry(bytes, metadataEntry, MAX_METADATA_BYTES)
  const parsed = parseCoreMetadata(metadataBytes, canonicalName, version)
  return { metadataBytes, ...parsed }
}

export async function inspectZipSdist(
  bytes: Artifact,
  canonicalName: string,
  version: string,
  unpackedLimit: number,
): Promise<InspectedArchive> {
  const entries = await inspectZip(bytes, MAX_ENTRIES, unpackedLimit)
  const pkgInfoEntry = entries.find((e) => {
    const parts = e.name.split('/')
    return parts.length === 2 && parts[1] === 'PKG-INFO'
  })
  if (!pkgInfoEntry) {
    throw new HttpError(400, 'Source distribution zip missing top-level PKG-INFO')
  }
  const pkgInfoBytes = await extractZipEntry(bytes, pkgInfoEntry, MAX_METADATA_BYTES)
  return parseCoreMetadata(pkgInfoBytes, canonicalName, version)
}

function readAscii(buf: Uint8Array, start: number, len: number): string {
  let end = start
  const limit = start + len
  while (end < limit && buf[end] !== 0) end++
  return utf8.decode(buf.subarray(start, end))
}

function parseTarNumber(buf: Uint8Array, start: number, len: number): number {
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
  return Number.parseInt(text, 8)
}

function verifyTarChecksum(header: Uint8Array): boolean {
  const stored = parseTarNumber(header, 148, 8)
  let unsignedSum = 0
  let signedSum = 0
  for (let i = 0; i < TAR_BLOCK; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : header[i]
    unsignedSum += byte
    signedSum += byte > 127 ? byte - 256 : byte
  }
  return stored === unsignedSum || stored === signedSum
}

function isZeroTarBlock(block: Uint8Array): boolean {
  for (let i = 0; i < TAR_BLOCK; i++) {
    if (block[i] !== 0) return false
  }
  return true
}

function parsePax(data: Uint8Array): Map<string, string> {
  const records = new Map<string, string>()
  const text = utf8.decode(data)
  let offset = 0
  while (offset < text.length) {
    const sp = text.indexOf(' ', offset)
    if (sp < 0) break
    const len = Number.parseInt(text.slice(offset, sp), 10)
    if (!Number.isFinite(len) || len <= 0 || offset + len > text.length) break
    const rec = text.slice(sp + 1, offset + len).replace(/\n$/, '')
    const eq = rec.indexOf('=')
    if (eq > 0) records.set(rec.slice(0, eq), rec.slice(eq + 1))
    offset += len
  }
  return records
}

export async function inspectTarGzSdist(
  gzipBytes: Artifact,
  canonicalName: string,
  version: string,
  unpackedLimit: number,
): Promise<InspectedArchive> {
  let totalDecompressed = 0
  let entryCount = 0
  let pending = new Uint8Array(0)
  let remainingFileBytes = 0
  let paddingBytes = 0
  let captureKind: 'none' | 'pax' | 'gnu-name' | 'pkg-info' = 'none'
  let captureChunks: Uint8Array[] = []
  let captureSize = 0
  let paxNext: Map<string, string> | null = null
  let gnuLongName: string | null = null
  let pkgInfoBytes: Uint8Array | null = null
  let fatal: HttpError | null = null

  function finishCapture(): void {
    if (captureKind === 'none') return
    const merged = new Uint8Array(captureSize)
    let off = 0
    for (const c of captureChunks) {
      merged.set(c, off)
      off += c.byteLength
    }
    if (captureKind === 'pax') paxNext = parsePax(merged)
    else if (captureKind === 'gnu-name') gnuLongName = readAscii(merged, 0, merged.byteLength)
    else if (captureKind === 'pkg-info' && !pkgInfoBytes) pkgInfoBytes = merged
    captureKind = 'none'
    captureChunks = []
    captureSize = 0
  }

  function processChunk(chunk: Uint8Array): void {
    if (fatal) return
    totalDecompressed += chunk.byteLength
    if (totalDecompressed > unpackedLimit) {
      throw new HttpError(413, 'Source distribution exceeds decompressed size limit')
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
          captureChunks.push(data.slice(offset, offset + take))
          captureSize += take
          if (captureSize > MAX_METADATA_BYTES) {
            throw new HttpError(400, 'Metadata entry in source distribution too large')
          }
        }
        offset += take
        remainingFileBytes -= take
        if (remainingFileBytes === 0) finishCapture()
        continue
      }
      if (paddingBytes > 0) {
        const skip = Math.min(paddingBytes, data.byteLength - offset)
        offset += skip
        paddingBytes -= skip
        continue
      }
      if (data.byteLength - offset < TAR_BLOCK) {
        pending = data.slice(offset)
        return
      }
      const header = data.subarray(offset, offset + TAR_BLOCK)
      offset += TAR_BLOCK
      if (isZeroTarBlock(header)) continue
      if (!verifyTarChecksum(header)) {
        throw new HttpError(400, 'Corrupt tar header in source distribution')
      }
      const typeflag = String.fromCharCode(header[156] || 0x30)
      let size = parseTarNumber(header, 124, 12)
      const nameField = readAscii(header, 0, 100)
      const prefixField = readAscii(header, 345, 155)

      if (typeflag === 'x' || typeflag === 'g') {
        remainingFileBytes = size
        paddingBytes = (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK
        captureKind = typeflag === 'x' ? 'pax' : 'none'
        continue
      }
      if (typeflag === 'L' || typeflag === 'K') {
        remainingFileBytes = size
        paddingBytes = (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK
        captureKind = typeflag === 'L' ? 'gnu-name' : 'none'
        continue
      }

      entryCount++
      if (entryCount > MAX_ENTRIES) {
        throw new HttpError(400, 'Too many entries in source distribution')
      }

      let rawPath = prefixField ? `${prefixField}/${nameField}` : nameField
      if (gnuLongName !== null) {
        rawPath = gnuLongName
        gnuLongName = null
      }
      if (paxNext !== null) {
        const pPath = paxNext.get('path')
        const pSize = paxNext.get('size')
        if (pPath) rawPath = pPath
        if (pSize && /^\d+$/.test(pSize)) size = Number(pSize)
        paxNext = null
      }

      if (size > unpackedLimit) {
        throw new HttpError(413, 'Source distribution entry exceeds size limit')
      }
      if (typeflag === '3' || typeflag === '4' || typeflag === '6') {
        throw new HttpError(400, 'Disallowed special file in source distribution')
      }

      const safePath = validateSafeEntryPath(rawPath)
      const parts = safePath.split('/')
      remainingFileBytes = size
      paddingBytes = (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK

      if ((typeflag === '0' || typeflag === '\0') && parts.length === 2 && parts[1] === 'PKG-INFO') {
        captureKind = 'pkg-info'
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
        fatal = err instanceof HttpError ? err : new HttpError(400, 'Invalid source distribution gzip')
      }
    }
  })

  try {
    const STEP = 4 * 1024
    let pushed = 0
    for await (const chunk of bytesOf(gzipBytes)) {
      for (let i = 0; i < chunk.length; i += STEP) {
        if (fatal) throw fatal
        const block = chunk.subarray(i, i + STEP)
        pushed += block.length
        gunzip.push(block, pushed === gzipBytes.byteLength)
      }
    }
  } catch (err) {
    if (err instanceof HttpError) throw err
    throw new HttpError(400, 'Invalid gzip stream in source distribution')
  }

  if (fatal) throw fatal
  if (remainingFileBytes > 0 || entryCount === 0 || !pkgInfoBytes) {
    throw new HttpError(400, 'Source distribution missing valid top-level PKG-INFO')
  }

  return parseCoreMetadata(pkgInfoBytes, canonicalName, version)
}
