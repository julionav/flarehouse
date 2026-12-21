import { gzipSync } from 'fflate'
import { digestBytes, encodeUtf8, toBase64, toHex } from './http.ts'

export interface TarEntryInput {
  readonly name: string
  readonly content?: string | Uint8Array
  readonly typeFlag?: string
  readonly linkName?: string
  readonly corruptChecksum?: boolean
  readonly rawHeaderOverride?: (header: Uint8Array) => void
}

function writeAscii(buf: Uint8Array, offset: number, length: number, value: string): void {
  const bytes = encodeUtf8(value)
  buf.set(bytes.subarray(0, length), offset)
}

function writeOctal(buf: Uint8Array, offset: number, length: number, value: number): void {
  const str = value.toString(8).padStart(length - 1, '0')
  writeAscii(buf, offset, length - 1, str)
  buf[offset + length - 1] = 0
}

function buildTarHeader(entry: TarEntryInput, size: number): Uint8Array {
  const header = new Uint8Array(512)
  writeAscii(header, 0, 100, entry.name)
  writeOctal(header, 100, 8, 0o644)
  writeOctal(header, 108, 8, 0)
  writeOctal(header, 116, 8, 0)
  writeOctal(header, 124, 12, size)
  writeOctal(header, 136, 12, Math.floor(Date.now() / 1000))
  header.fill(0x20, 148, 156)
  header[156] = (entry.typeFlag ?? '0').charCodeAt(0)
  if (entry.linkName) {
    writeAscii(header, 157, 100, entry.linkName)
  }
  writeAscii(header, 257, 6, 'ustar')
  writeAscii(header, 263, 2, '00')

  entry.rawHeaderOverride?.(header)

  let sum = 0
  for (let i = 0; i < 512; i++) {
    sum += header[i]!
  }
  if (entry.corruptChecksum) {
    sum += 7
  }
  const chk = sum.toString(8).padStart(6, '0')
  writeAscii(header, 148, 6, chk)
  header[154] = 0
  header[155] = 0x20
  return header
}

export function buildRawTar(entries: readonly TarEntryInput[], omitTrailer = false): Uint8Array<ArrayBuffer> {
  const blocks: Uint8Array[] = []
  let total = 0

  for (const entry of entries) {
    const contentBytes =
      entry.content === undefined
        ? new Uint8Array(0)
        : typeof entry.content === 'string'
          ? encodeUtf8(entry.content)
          : entry.content
    const header = buildTarHeader(entry, contentBytes.byteLength)
    blocks.push(header)
    total += 512

    if (contentBytes.byteLength > 0) {
      blocks.push(contentBytes)
      total += contentBytes.byteLength
      const pad = (512 - (contentBytes.byteLength % 512)) % 512
      if (pad > 0) {
        blocks.push(new Uint8Array(pad))
        total += pad
      }
    }
  }

  if (!omitTrailer) {
    blocks.push(new Uint8Array(1024))
    total += 1024
  }

  const out = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const b of blocks) {
    out.set(b, offset)
    offset += b.byteLength
  }
  return out
}

export function createTarball(
  entries: readonly TarEntryInput[],
  omitTrailer = false,
): Uint8Array<ArrayBuffer> {
  const tar = buildRawTar(entries, omitTrailer)
  const gz = gzipSync(tar)
  const out = new Uint8Array(new ArrayBuffer(gz.byteLength))
  out.set(gz)
  return out
}

export function createPackageTarball(
  name: string,
  version: string,
  extraEntries: readonly TarEntryInput[] = [],
  packageJsonExtra: Record<string, unknown> = {},
): Uint8Array<ArrayBuffer> {
  const pkgJson = JSON.stringify({ name, version, main: 'index.js', ...packageJsonExtra }, null, 2)
  return createTarball([
    { name: 'package/package.json', content: pkgJson },
    { name: 'package/index.js', content: `export const version = ${JSON.stringify(version)}\n` },
    ...extraEntries,
  ])
}

export async function buildPublishBody(options: {
  readonly name: string
  readonly version: string
  readonly tarball?: Uint8Array<ArrayBuffer>
  readonly distTags?: Record<string, string> | null
  readonly manifestExtra?: Record<string, unknown>
  readonly bodyExtra?: Record<string, unknown>
  readonly attachmentKey?: string
  readonly omitDist?: boolean
}): Promise<{
  readonly body: Record<string, unknown>
  readonly tarball: Uint8Array<ArrayBuffer>
  readonly shasum: string
  readonly integrity: string
}> {
  const tarball = options.tarball ?? createPackageTarball(options.name, options.version)
  const [sha1, sha512] = await Promise.all([digestBytes('SHA-1', tarball), digestBytes('SHA-512', tarball)])
  const shasum = toHex(sha1)
  const integrity = `sha512-${toBase64(sha512)}`
  const attachmentKey = options.attachmentKey ?? `${options.name}-${options.version}.tgz`

  const versionManifest: Record<string, unknown> = {
    _id: `${options.name}@${options.version}`,
    name: options.name,
    version: options.version,
    main: 'index.js',
    ...options.manifestExtra,
  }
  if (!options.omitDist) {
    versionManifest.dist = {
      shasum,
      integrity,
      tarball: `https://evil.example.invalid/${options.name}/-/${attachmentKey}`,
    }
  }

  const body: Record<string, unknown> = {
    _id: options.name,
    name: options.name,
    versions: {
      [options.version]: versionManifest,
    },
    _attachments: {
      [attachmentKey]: {
        content_type: 'application/octet-stream',
        data: toBase64(tarball),
        length: tarball.byteLength,
      },
    },
    ...options.bodyExtra,
  }

  if (options.distTags !== null) {
    body['dist-tags'] = options.distTags ?? { latest: options.version }
  }

  return { body, tarball, shasum, integrity }
}
