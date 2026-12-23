import { mapBounded } from '../storage/store'
import type { FileInfo } from '../contract.ts'
import { downloadUrlFor, resolveRelease } from './formats.ts'
import { buildInstallInstructions } from './install.ts'
import {
  constantTimeEqual,
  digestHex,
  isTextLikeFile,
  normalizeExpectedSha256,
  readBoundedStream,
  sha256ToSri,
  sha512ToSri,
  UTF8_LOSSY_DECODER,
} from './integrity.ts'
import {
  formatToolSuccess,
  getReadablePackage,
  handleRegistryHttpError,
  totalBytesOf,
} from './tools-shared.ts'
import { JSON_RPC_ERRORS, McpRpcError, ToolExecutionError } from './types.ts'
import type { McpToolResult, RegistryProvider } from './types.ts'
import {
  parseBoundedInt,
  parseFilename,
  parseFormat,
  parseOptionalBoolean,
  parseOptionalFilename,
  parseOptionalString,
  parseOptionalVersionOrTag,
  parsePackageName,
  rejectUnknownKeys,
} from './validate.ts'

const MAX_VERIFY_BYTES = 16 * 1024 * 1024

export async function runListFiles(
  args: Record<string, unknown>,
  registryFor: RegistryProvider,
): Promise<McpToolResult> {
  rejectUnknownKeys(args, ['format', 'name', 'version'])
  const format = parseFormat(args.format)
  const name = parsePackageName(args.name)
  const requestedVersion = parseOptionalVersionOrTag(args.version)

  const { registry, pkg } = await getReadablePackage(registryFor, format, name)
  const resolved = resolveRelease(pkg, requestedVersion)
  if (!resolved) {
    throw new ToolExecutionError(
      requestedVersion
        ? `Version or tag "${requestedVersion}" was not found for ${format} package "${pkg.name}".`
        : `Package "${pkg.name}" in format "${format}" has no releases.`,
    )
  }

  const { release, resolvedVia, matchedTag } = resolved
  return formatToolSuccess({
    format: pkg.format,
    name: pkg.name,
    requestedVersion: requestedVersion ?? null,
    resolvedVersion: release.version,
    resolvedVia,
    matchedTag,
    createdAt: release.createdAt,
    publisher: release.publisher,
    yanked: Boolean(release.yanked),
    fileCount: release.files.length,
    totalBytes: totalBytesOf(release.files),
    files: release.files.map((file) => ({
      name: file.name,
      size: file.size,
      contentType: file.contentType,
      sha256: file.sha256.toLowerCase(),
      sha256Sri: sha256ToSri(file.sha256),
      downloadUrl: downloadUrlFor(format, registry.base, pkg.name, release, file),
    })),
  })
}

export async function runReadFile(
  args: Record<string, unknown>,
  registryFor: RegistryProvider,
): Promise<McpToolResult> {
  rejectUnknownKeys(args, ['format', 'name', 'version', 'file', 'maxBytes'])
  const format = parseFormat(args.format)
  const name = parsePackageName(args.name)
  const requestedVersion = parseOptionalVersionOrTag(args.version)
  const filename = parseFilename(args.file)
  const maxBytes = parseBoundedInt(args.maxBytes, 'maxBytes', 64, 262_144, 65_536)

  const { registry, pkg } = await getReadablePackage(registryFor, format, name)
  const resolved = resolveRelease(pkg, requestedVersion)
  if (!resolved) {
    throw new ToolExecutionError(
      requestedVersion
        ? `Version or tag "${requestedVersion}" was not found for ${format} package "${pkg.name}".`
        : `Package "${pkg.name}" in format "${format}" has no releases.`,
    )
  }

  const { release } = resolved
  const fileInfo = release.files.find((f) => f.name === filename)
  if (!fileInfo) {
    throw new ToolExecutionError(
      `File "${filename}" was not found in ${format} package "${pkg.name}" version "${release.version}".`,
    )
  }

  if (!isTextLikeFile(fileInfo.name, fileInfo.contentType, new Uint8Array(0))) {
    throw new ToolExecutionError(
      `File "${fileInfo.name}" (${fileInfo.contentType}) is a binary artifact. Use verify_integrity or get_install_instructions instead of read_file.`,
    )
  }

  let response: Response
  try {
    response = await registry.download(pkg.name, release.version, fileInfo.name)
  } catch (err) {
    handleRegistryHttpError(err, `file "${fileInfo.name}" of ${format} package "${pkg.name}"`)
  }

  if (!response.ok) {
    throw new ToolExecutionError(`Unable to download file "${fileInfo.name}" (status ${response.status}).`)
  }

  const { data, truncated } = await readBoundedStream(response.body, maxBytes)
  if (!isTextLikeFile(fileInfo.name, fileInfo.contentType, data)) {
    throw new ToolExecutionError(
      `File "${fileInfo.name}" contains binary data and cannot be inspected as UTF-8 text.`,
    )
  }

  const text = UTF8_LOSSY_DECODER.decode(data)
  return formatToolSuccess({
    format: pkg.format,
    name: pkg.name,
    version: release.version,
    file: fileInfo.name,
    contentType: fileInfo.contentType,
    size: fileInfo.size,
    sha256: fileInfo.sha256.toLowerCase(),
    returnedBytes: data.byteLength,
    truncated,
    text,
  })
}

export async function runVerifyIntegrity(
  args: Record<string, unknown>,
  registryFor: RegistryProvider,
): Promise<McpToolResult> {
  rejectUnknownKeys(args, ['format', 'name', 'version', 'file', 'expectedSha256', 'verifyContent'])
  const format = parseFormat(args.format)
  const name = parsePackageName(args.name)
  const requestedVersion = parseOptionalVersionOrTag(args.version)
  const requestedFile = parseOptionalFilename(args.file)
  const expectedRaw = parseOptionalString(args.expectedSha256, 'expectedSha256', 128)
  const verifyContent = parseOptionalBoolean(args.verifyContent, 'verifyContent', false)

  let normalizedExpected: string | null = null
  if (expectedRaw !== undefined) {
    normalizedExpected = normalizeExpectedSha256(expectedRaw)
    if (!normalizedExpected) {
      throw new McpRpcError(
        JSON_RPC_ERRORS.INVALID_PARAMS,
        'Invalid "expectedSha256": expected 64-character hex, sha256:<hex>, or sha256-<base64> SRI.',
      )
    }
  }

  const { registry, pkg } = await getReadablePackage(registryFor, format, name)
  const resolved = resolveRelease(pkg, requestedVersion)
  if (!resolved) {
    throw new ToolExecutionError(
      requestedVersion
        ? `Version or tag "${requestedVersion}" was not found for ${format} package "${pkg.name}".`
        : `Package "${pkg.name}" in format "${format}" has no releases.`,
    )
  }

  const { release, resolvedVia, matchedTag } = resolved
  let targetFiles: FileInfo[]
  if (requestedFile) {
    const found = release.files.find((f) => f.name === requestedFile)
    if (!found) {
      throw new ToolExecutionError(
        `File "${requestedFile}" was not found in ${format} package "${pkg.name}" version "${release.version}".`,
      )
    }
    targetFiles = [found]
  } else {
    if (normalizedExpected !== null && release.files.length !== 1) {
      throw new ToolExecutionError(
        `Specify "file" when using expectedSha256 on a release with ${release.files.length} files.`,
      )
    }
    targetFiles = release.files
  }

  if (verifyContent) {
    const declaredTotal = totalBytesOf(targetFiles)
    if (declaredTotal > MAX_VERIFY_BYTES) {
      throw new ToolExecutionError(
        `Selected files (${declaredTotal} bytes) exceed the ${MAX_VERIFY_BYTES} byte streaming verification limit. Specify a single "file" instead.`,
      )
    }
  }

  const verifiedEntries = await mapBounded(
    targetFiles,
    async (fileInfo) => {
      const manifestSha256 = fileInfo.sha256.toLowerCase()
      const entry: Record<string, unknown> = {
        name: fileInfo.name,
        size: fileInfo.size,
        contentType: fileInfo.contentType,
        sha256: manifestSha256,
        sha256Sri: sha256ToSri(manifestSha256),
        downloadUrl: downloadUrlFor(format, registry.base, pkg.name, release, fileInfo),
      }

      let ok = true
      let computedSha256: string | null = null
      if (verifyContent) {
        let response: Response
        try {
          response = await registry.download(pkg.name, release.version, fileInfo.name)
        } catch (err) {
          handleRegistryHttpError(err, `file "${fileInfo.name}" of ${format} package "${pkg.name}"`)
        }
        if (!response.ok) {
          throw new ToolExecutionError(
            `Unable to download file "${fileInfo.name}" for verification (status ${response.status}).`,
          )
        }
        const { data, truncated } = await readBoundedStream(response.body, MAX_VERIFY_BYTES)
        if (truncated) {
          throw new ToolExecutionError(
            `File "${fileInfo.name}" exceeded the ${MAX_VERIFY_BYTES} byte verification limit while streaming.`,
          )
        }
        const [sha256, sha512, sha1] = await Promise.all([
          digestHex('SHA-256', data),
          digestHex('SHA-512', data),
          digestHex('SHA-1', data),
        ])
        computedSha256 = sha256
        const contentMatchesManifest = constantTimeEqual(sha256, manifestSha256)
        if (!contentMatchesManifest) ok = false

        entry.contentVerified = true
        entry.contentByteLength = data.byteLength
        entry.computedSha256 = sha256
        entry.contentMatchesManifest = contentMatchesManifest
        entry.sha512 = sha512
        entry.sha512Sri = sha512ToSri(sha512)
        entry.sha1 = sha1
      }

      if (normalizedExpected !== null) {
        const manifestMatches = constantTimeEqual(manifestSha256, normalizedExpected)
        const contentMatches = computedSha256 ? constantTimeEqual(computedSha256, normalizedExpected) : true
        const verified = manifestMatches && contentMatches
        if (!verified) ok = false

        entry.expectedSha256 = normalizedExpected
        entry.verified = verified
      }

      return { entry, ok }
    },
    2,
  )

  const performedCheck = verifyContent || normalizedExpected !== null
  return formatToolSuccess({
    format: pkg.format,
    name: pkg.name,
    version: release.version,
    resolvedVia,
    matchedTag,
    yanked: Boolean(release.yanked),
    checked: performedCheck,
    verified: performedCheck ? verifiedEntries.every((item) => item.ok) : null,
    files: verifiedEntries.map((item) => item.entry),
  })
}

export async function runGetInstallInstructions(
  args: Record<string, unknown>,
  registryFor: RegistryProvider,
): Promise<McpToolResult> {
  rejectUnknownKeys(args, ['format', 'name', 'version', 'file'])
  const format = parseFormat(args.format)
  const name = parsePackageName(args.name)
  const requestedVersion = parseOptionalVersionOrTag(args.version)
  const requestedFile = parseOptionalFilename(args.file)

  const { registry, pkg } = await getReadablePackage(registryFor, format, name)
  const resolved = resolveRelease(pkg, requestedVersion)
  if (!resolved) {
    throw new ToolExecutionError(
      requestedVersion
        ? `Version or tag "${requestedVersion}" was not found for ${format} package "${pkg.name}".`
        : `Package "${pkg.name}" in format "${format}" has no releases.`,
    )
  }

  if (requestedFile && !resolved.release.files.some((f) => f.name === requestedFile)) {
    throw new ToolExecutionError(
      `File "${requestedFile}" was not found in ${format} package "${pkg.name}" version "${resolved.release.version}".`,
    )
  }

  const instructions = buildInstallInstructions(
    format,
    registry.base,
    pkg,
    resolved.release,
    resolved.matchedTag,
    requestedFile,
  )

  return formatToolSuccess({
    ...instructions,
    resolvedVia: resolved.resolvedVia,
    yanked: Boolean(resolved.release.yanked),
  })
}
