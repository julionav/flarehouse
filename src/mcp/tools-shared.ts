import { HttpError } from '../contract.ts'
import type { FileInfo, Format, PackageInfo, Release } from '../contract.ts'
import { canonicalNameCandidates, latestVersionOf } from './formats.ts'
import { McpRpcError, ToolExecutionError } from './types.ts'
import { mapBounded } from '../storage/store'
import type { McpToolResult, RegistryProvider, RegistryReader as Registry } from './types.ts'
import { isRecord } from './validate.ts'

export function formatToolSuccess(structured: Record<string, unknown>): McpToolResult {
  const text = JSON.stringify(structured)
  if (text.length > 1_048_576 || new TextEncoder().encode(text).length > 1_048_576)
    throw new ToolExecutionError('Result exceeds 1 MiB. Narrow the request.')
  return {
    content: [{ type: 'text', text }],
    structuredContent: structured,
  }
}

export function formatToolError(message: string): McpToolResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  }
}

export function handleRegistryHttpError(err: unknown, context: string): never {
  if (err instanceof HttpError) {
    if (err.status === 401 || err.status === 413) {
      throw err
    }
    if (err.status === 403) {
      throw new ToolExecutionError(`Access denied: token lacks read permission for ${context}.`)
    }
    if (err.status === 404) {
      throw new ToolExecutionError(`Not found: ${context}.`)
    }
    throw new ToolExecutionError(`Registry error while accessing ${context}.`)
  }
  if (err instanceof McpRpcError || err instanceof ToolExecutionError) {
    throw err
  }
  throw new ToolExecutionError(`Unable to access ${context}.`)
}

export interface FormatListResult {
  format: Format
  registry: Registry | null
  packages: PackageInfo[]
  accessible: boolean
}

export async function listReadableForFormat(
  registryFor: RegistryProvider,
  format: Format,
  tolerateForbidden: boolean,
): Promise<FormatListResult> {
  let registry: Registry
  try {
    registry = registryFor(format)
  } catch (err) {
    if (tolerateForbidden && err instanceof HttpError && err.status === 403) {
      return { format, registry: null, packages: [], accessible: false }
    }
    handleRegistryHttpError(err, `format "${format}"`)
  }

  try {
    const listed = await registry.list()
    const authorized = listed.filter((pkg) => registry.can('read', pkg.name))
    return { format, registry, packages: authorized, accessible: true }
  } catch (err) {
    if (tolerateForbidden && err instanceof HttpError && err.status === 403) {
      return { format, registry, packages: [], accessible: false }
    }
    handleRegistryHttpError(err, `format "${format}"`)
  }
}

export async function listReadableAcrossFormats(
  registryFor: RegistryProvider,
  targetFormats: readonly Format[],
  tolerateForbidden: boolean,
): Promise<FormatListResult[]> {
  return mapBounded(
    [...targetFormats],
    (fmt) => listReadableForFormat(registryFor, fmt, tolerateForbidden),
    2,
  )
}

export async function getReadablePackage(
  registryFor: RegistryProvider,
  format: Format,
  name: string,
): Promise<{ registry: Registry; pkg: PackageInfo }> {
  let registry: Registry
  try {
    registry = registryFor(format)
  } catch (err) {
    handleRegistryHttpError(err, `${format} package "${name}"`)
  }

  const candidates = canonicalNameCandidates(format, name)
  let permittedCandidateCount = 0

  for (const candidate of candidates) {
    if (!registry.can('read', candidate)) continue
    permittedCandidateCount += 1
    let pkg: PackageInfo | null
    try {
      pkg = await registry.get(candidate)
    } catch (err) {
      if (err instanceof HttpError && err.status === 403 && candidate !== name) {
        continue
      }
      handleRegistryHttpError(err, `${format} package "${name}"`)
    }
    if (pkg) {
      return { registry, pkg }
    }
  }

  if (permittedCandidateCount === 0) {
    throw new ToolExecutionError(
      `Access denied: token lacks read permission for ${format} package "${name}".`,
    )
  }

  throw new ToolExecutionError(`Package "${name}" was not found in format "${format}".`)
}

export function summarizePackage(pkg: PackageInfo): Record<string, unknown> {
  return {
    format: pkg.format,
    name: pkg.name,
    latestVersion: latestVersionOf(pkg),
    releaseCount: pkg.releases.length,
    tags: pkg.tags,
    updatedAt: pkg.updatedAt,
    hasYanked: pkg.releases.some((r) => Boolean(r.yanked)),
  }
}

export function totalBytesOf(files: readonly FileInfo[]): number {
  let total = 0
  for (const f of files) total += f.size
  return total
}

export function extractDescription(release: Release | null): string | null {
  if (!release || !isRecord(release.metadata)) return null
  const candidate = release.metadata.description ?? release.metadata.summary
  if (typeof candidate !== 'string') return null
  const trimmed = candidate.trim()
  if (trimmed.length === 0) return null
  return trimmed.length > 240 ? `${trimmed.slice(0, 240)}…` : trimmed
}
