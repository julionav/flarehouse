import { HttpError } from '../../contract.ts'
import { bytesOf, sliceBytes, type Artifact } from '../../core/files'
import { digestBytes, toBase64, toHex } from './http.ts'
import { TarStreamValidator, type TarballLimits } from './tar-reader.ts'
export {
  MAX_PACKAGE_JSON_BYTES,
  MAX_PAX_HEADER_BYTES,
  MAX_TAR_ENTRIES,
  MAX_UNPACKED_BYTES,
  type TarballLimits,
} from './tar-reader.ts'

const STREAM_CHUNK_SIZE = 64 * 1024
export interface ValidatedTarball {
  readonly shasum: string
  readonly integrity: string
  readonly fileCount: number
  readonly unpackedSize: number
  readonly hasBindingGyp: boolean
  readonly hasShrinkwrap: boolean
  readonly packageJson: Record<string, unknown>
}

export interface ExpectedIntegrity {
  readonly shasum?: string | undefined
  readonly integrity?: string | undefined
}

async function streamGunzipAndValidate(
  bytes: Artifact,
  expectedName: string,
  expectedVersion: string,
  limits?: TarballLimits,
): Promise<{ readonly tar: TarStreamValidator; readonly packageJson: Record<string, unknown> }> {
  const tar = new TarStreamValidator(limits)
  const ds = new DecompressionStream('gzip')
  const writer = ds.writable.getWriter()
  const reader = ds.readable.getReader()
  let aborted = false

  const writePromise = (async () => {
    try {
      for await (const block of bytesOf(bytes)) {
        for (let off = 0; off < block.length && !aborted; off += STREAM_CHUNK_SIZE)
          await writer.write(block.subarray(off, off + STREAM_CHUNK_SIZE) as Uint8Array<ArrayBuffer>)
        if (aborted) break
      }
      if (!aborted) await writer.close()
    } catch (err) {
      // Also propagate a failed scratch read. A reader must never wait on an unclosed writer.
      await writer.abort(err).catch(() => {})
    }
  })()

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) {
        tar.push(value)
      }
    }
  } catch (err) {
    aborted = true
    await reader.cancel().catch(() => {})
    await writer.abort().catch(() => {})
    await writePromise
    if (err instanceof HttpError) throw err
    throw new HttpError(400, 'Corrupt or invalid gzip tarball')
  } finally {
    reader.releaseLock()
  }

  await writePromise
  const packageJson = tar.finish(expectedName, expectedVersion)
  return { tar, packageJson }
}

async function artifactDigest(algorithm: 'SHA-1' | 'SHA-256' | 'SHA-512', bytes: Artifact) {
  if (bytes instanceof Uint8Array) return digestBytes(algorithm, bytes as Uint8Array<ArrayBuffer>)
  if (algorithm === 'SHA-256')
    return Uint8Array.from(bytes.sha256.match(/../g)!, (s) => Number.parseInt(s, 16))
  const digest = bytes.hashes.get(algorithm === 'SHA-1' ? 'sha1' : 'sha512')
  if (!digest) throw new HttpError(503, 'Missing staged digest')
  return digest
}
export async function validateTarballAndIntegrity(
  bytes: Artifact,
  expectedName: string,
  expectedVersion: string,
  expected?: ExpectedIntegrity,
  limits?: TarballLimits,
): Promise<ValidatedTarball> {
  if (!bytes.byteLength) throw new HttpError(400, 'Empty tarball')
  const magic = await sliceBytes(bytes, 0, Math.min(2, bytes.byteLength))
  if (bytes.byteLength < 10 || magic[0] !== 0x1f || magic[1] !== 0x8b) {
    throw new HttpError(400, 'Tarball is not a valid gzip archive')
  }

  // Overlap native Web Crypto hashing with native streaming DecompressionStream('gzip')
  const [sha1Bytes, sha512Bytes, validatedTar] = await Promise.all([
    artifactDigest('SHA-1', bytes),
    artifactDigest('SHA-512', bytes),
    streamGunzipAndValidate(bytes, expectedName, expectedVersion, limits),
  ])
  const { tar, packageJson } = validatedTar

  const shasum = toHex(sha1Bytes)
  const integrity = `sha512-${toBase64(sha512Bytes)}`

  if (expected?.shasum !== undefined && expected.shasum.toLowerCase() !== shasum) {
    throw new HttpError(400, 'Tarball shasum mismatch')
  }
  if (expected?.integrity !== undefined) {
    await verifySriIntegrity(expected.integrity, bytes, sha1Bytes, sha512Bytes)
  }

  return {
    shasum,
    integrity,
    fileCount: tar.fileCount,
    unpackedSize: tar.unpackedSize,
    hasBindingGyp: tar.hasBindingGyp,
    hasShrinkwrap: tar.hasShrinkwrap,
    packageJson,
  }
}

async function verifySriIntegrity(
  sri: string,
  bytes: Artifact,
  sha1Bytes: Uint8Array<ArrayBuffer>,
  sha512Bytes: Uint8Array<ArrayBuffer>,
): Promise<void> {
  const tokens = sri.trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) throw new HttpError(400, 'Invalid dist.integrity format')
  let sha256B64: string | null = null
  const sha512B64 = toBase64(sha512Bytes)
  const sha1B64 = toBase64(sha1Bytes)
  let verifiedAtLeastOne = false

  for (const token of tokens) {
    const dash = token.indexOf('-')
    if (dash <= 0 || dash === token.length - 1) throw new HttpError(400, 'Invalid dist.integrity format')
    const algo = token.slice(0, dash).toLowerCase()
    const digest = token.slice(dash + 1)
    if (algo === 'sha512') {
      if (digest !== sha512B64) throw new HttpError(400, 'Tarball integrity mismatch')
      verifiedAtLeastOne = true
    } else if (algo === 'sha256') {
      sha256B64 ??= toBase64(await artifactDigest('SHA-256', bytes))
      if (digest !== sha256B64) throw new HttpError(400, 'Tarball integrity mismatch')
      verifiedAtLeastOne = true
    } else if (algo === 'sha1') {
      if (digest !== sha1B64) throw new HttpError(400, 'Tarball integrity mismatch')
      verifiedAtLeastOne = true
    }
  }
  if (!verifiedAtLeastOne) throw new HttpError(400, 'Unsupported dist.integrity algorithm')
}
