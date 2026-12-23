import { Gunzip } from 'fflate'
import { type Artifact, bytesOf, sliceBytes } from '../../core/files'
import { HttpError } from '../../contract'

const MAX_ENTRIES = 10_000
const MAX_CARGO_TOML_BYTES = 1024 * 1024
const BLOCK_SIZE = 512

const utf8 = new TextDecoder('utf-8', { fatal: false })
const utf8Fatal = new TextDecoder('utf-8', { fatal: true })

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
  let offset = 0
  while (offset < data.byteLength) {
    let sp = offset
    while (sp < data.byteLength && data[sp] !== 0x20) sp++
    if (sp >= data.byteLength || sp === offset) {
      throw new HttpError(400, 'Malformed PAX header in crate archive')
    }
    const lenStr = utf8.decode(data.subarray(offset, sp))
    if (!/^[0-9]+$/.test(lenStr)) {
      throw new HttpError(400, 'Invalid PAX record length in crate archive')
    }
    const len = Number.parseInt(lenStr, 10)
    if (!Number.isSafeInteger(len) || len <= sp - offset + 1 || offset + len > data.byteLength) {
      throw new HttpError(400, 'Invalid PAX record bounds in crate archive')
    }
    const end = offset + len
    if (data[end - 1] !== 0x0a) {
      throw new HttpError(400, 'PAX record missing trailing newline in crate archive')
    }
    let record: string
    try {
      record = utf8Fatal.decode(data.subarray(sp + 1, end - 1))
    } catch {
      throw new HttpError(400, 'Invalid UTF-8 in crate PAX header')
    }
    const eq = record.indexOf('=')
    if (eq <= 0) {
      throw new HttpError(400, 'Malformed PAX key-value record in crate archive')
    }
    const key = record.slice(0, eq)
    if ((key === 'path' || key === 'linkpath' || key === 'size') && records.has(key)) {
      throw new HttpError(400, 'Duplicate PAX header attribute in crate archive')
    }
    records.set(key, record.slice(eq + 1))
    offset = end
  }
  return records
}

function validateTarPath(rawPath: string, expectedPrefix: string): string {
  if (/\p{Cc}/u.test(rawPath)) {
    throw new HttpError(400, 'Invalid path in crate archive')
  }
  let cleaned = rawPath
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2)
  if (
    cleaned.length === 0 ||
    cleaned.startsWith('/') ||
    cleaned.includes('\\') ||
    /^[A-Za-z]:/.test(cleaned)
  ) {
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

function checkNoParentSymlink(path: string, symlinks: ReadonlySet<string>): void {
  if (symlinks.size === 0) return
  let idx = path.indexOf('/')
  while (idx !== -1) {
    if (symlinks.has(path.slice(0, idx).toLowerCase())) {
      throw new HttpError(400, 'Crate archive entry traverses through a symlink')
    }
    idx = path.indexOf('/', idx + 1)
  }
}

function validateLinkTarget(
  entryPath: string,
  target: string,
  expectedPrefix: string,
  isHardlink: boolean,
): string {
  if (
    target.length === 0 ||
    /\p{Cc}/u.test(target) ||
    target.startsWith('/') ||
    target.includes('\\') ||
    /^[A-Za-z]:/.test(target)
  ) {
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
  return resolved.join('/')
}

function validateCargoTomlContent(bytes: Uint8Array, canonicalName: string, version: string): void {
  if (bytes.byteLength === 0) {
    throw new HttpError(400, 'Empty Cargo.toml in crate archive')
  }
  let text: string
  try {
    text = utf8Fatal.decode(bytes)
  } catch {
    throw new HttpError(400, 'Cargo.toml must be valid UTF-8')
  }
  let inPackage = false
  let foundPackageSection = false
  let foundName: string | null = null
  let foundVersion: string | null = null
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (line.length === 0) continue
    if (line.startsWith('[')) {
      inPackage = line === '[package]'
      if (inPackage) foundPackageSection = true
      continue
    }
    if (!inPackage) continue
    const m = /^([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"/.exec(line)
    if (!m) continue
    if (m[1] === 'name' && foundName === null) foundName = m[2]
    if (m[1] === 'version' && foundVersion === null) foundVersion = m[2]
  }
  if (!foundPackageSection) {
    throw new HttpError(400, 'Cargo.toml missing [package] section')
  }
  if (foundName !== null && foundName.toLowerCase().replaceAll('_', '-') !== canonicalName) {
    throw new HttpError(400, 'Cargo.toml package name does not match publish metadata')
  }
  if (foundVersion !== null && foundVersion !== version) {
    throw new HttpError(400, 'Cargo.toml package version does not match publish metadata')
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
  const symlinks = new Set<string>()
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
      if (foundCargoToml) {
        throw new HttpError(400, 'Duplicate Cargo.toml in crate archive')
      }
      validateCargoTomlContent(merged, canonicalName, version)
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

      if (typeflag === 'g') {
        throw new HttpError(400, 'Global PAX headers are not supported in crate archive')
      }
      if (typeflag === 'x') {
        remainingFileBytes = size
        paddingBytes = (BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE
        captureKind = 'pax'
        continue
      }
      if (typeflag === 'L' || typeflag === 'K') {
        remainingFileBytes = size
        paddingBytes = (BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE
        captureKind = typeflag === 'L' ? 'gnu-name' : 'gnu-link'
        continue
      }
      if (typeflag !== '0' && typeflag !== '7' && typeflag !== '5' && typeflag !== '1' && typeflag !== '2') {
        throw new HttpError(400, 'Disallowed special file in crate archive')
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
        if (pPath !== undefined) rawPath = pPath
        if (pLink !== undefined) rawLink = pLink
        if (pSize !== undefined) {
          if (!/^\d+$/.test(pSize)) throw new HttpError(400, 'Invalid PAX size in crate archive')
          const parsedSize = Number(pSize)
          if (!Number.isSafeInteger(parsedSize))
            throw new HttpError(400, 'PAX size overflow in crate archive')
          size = parsedSize
        }
        paxNext = null
      }

      if (size > unpackedLimit) {
        throw new HttpError(413, 'Crate archive entry exceeds size limit')
      }

      const normalizedPath = validateTarPath(rawPath, expectedPrefix)
      checkNoParentSymlink(normalizedPath, symlinks)
      if (typeflag === '1' || typeflag === '2') {
        const resolved = validateLinkTarget(normalizedPath, rawLink, expectedPrefix, typeflag === '1')
        checkNoParentSymlink(resolved, symlinks)
        if (symlinks.has(resolved.toLowerCase())) {
          throw new HttpError(400, 'Crate archive contains chained symlink target')
        }
        if (typeflag === '2') symlinks.add(normalizedPath.toLowerCase())
      }

      remainingFileBytes = size
      paddingBytes = (BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE

      if ((typeflag === '0' || typeflag === '7') && normalizedPath.toLowerCase() === expectedCargoToml) {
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
  if (remainingFileBytes > 0 || paddingBytes > 0 || pending.byteLength > 0 || entryCount === 0) {
    throw new HttpError(400, 'Truncated or invalid tar archive')
  }
  if (!foundCargoToml) {
    throw new HttpError(400, 'Crate archive missing <name>-<version>/Cargo.toml')
  }
}
