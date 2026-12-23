import { mapBounded } from '../storage/store'
import { HttpError } from '../contract.ts'
import type { Format } from '../contract.ts'
import { downloadUrlFor, extractDependencies, resolveRelease } from './formats.ts'
import type { NormalizedDependency } from './formats.ts'
import { sha256ToSri } from './integrity.ts'
import { formatToolSuccess, getReadablePackage, totalBytesOf } from './tools-shared.ts'
import { JSON_RPC_ERRORS, McpRpcError, ToolExecutionError } from './types.ts'
import type { McpToolResult, RegistryProvider } from './types.ts'
import {
  isRecord,
  parseFormat,
  parseOptionalVersionOrTag,
  parsePackageName,
  parseVersionOrTag,
  rejectUnknownKeys,
} from './validate.ts'

const MAX_RESOLVE_ITEMS = 50

function depKey(dep: NormalizedDependency): string {
  return `${dep.kind}:${dep.name}`
}

export async function runCompareVersions(
  args: Record<string, unknown>,
  registryFor: RegistryProvider,
): Promise<McpToolResult> {
  rejectUnknownKeys(args, ['format', 'name', 'fromVersion', 'toVersion'])
  const format = parseFormat(args.format)
  const name = parsePackageName(args.name)
  const fromSpec = parseVersionOrTag(args.fromVersion, 'fromVersion')
  const toSpec = parseOptionalVersionOrTag(args.toVersion, 'toVersion')

  const { pkg } = await getReadablePackage(registryFor, format, name)
  const fromResolved = resolveRelease(pkg, fromSpec)
  if (!fromResolved) {
    throw new ToolExecutionError(
      `Baseline version or tag "${fromSpec}" was not found for ${format} package "${pkg.name}".`,
    )
  }
  const toResolved = resolveRelease(pkg, toSpec)
  if (!toResolved) {
    throw new ToolExecutionError(
      toSpec
        ? `Target version or tag "${toSpec}" was not found for ${format} package "${pkg.name}".`
        : `Package "${pkg.name}" in format "${format}" has no target release.`,
    )
  }

  const fromRel = fromResolved.release
  const toRel = toResolved.release
  const fromFiles = new Map(fromRel.files.map((f) => [f.name, f]))
  const toFiles = new Map(toRel.files.map((f) => [f.name, f]))

  const addedFiles: Record<string, unknown>[] = []
  const removedFiles: Record<string, unknown>[] = []
  const changedFiles: Record<string, unknown>[] = []
  const unchangedFiles: string[] = []

  for (const [fileName, file] of toFiles) {
    const prev = fromFiles.get(fileName)
    if (!prev) {
      addedFiles.push({ name: file.name, size: file.size, sha256: file.sha256.toLowerCase() })
    } else if (prev.sha256.toLowerCase() !== file.sha256.toLowerCase()) {
      changedFiles.push({
        name: file.name,
        fromSize: prev.size,
        toSize: file.size,
        sizeDelta: file.size - prev.size,
        fromSha256: prev.sha256.toLowerCase(),
        toSha256: file.sha256.toLowerCase(),
      })
    } else {
      unchangedFiles.push(file.name)
    }
  }
  for (const [fileName, prev] of fromFiles) {
    if (!toFiles.has(fileName)) {
      removedFiles.push({ name: prev.name, size: prev.size, sha256: prev.sha256.toLowerCase() })
    }
  }

  const fromDeps = new Map(extractDependencies(pkg.format, fromRel).map((d) => [depKey(d), d]))
  const toDeps = new Map(extractDependencies(pkg.format, toRel).map((d) => [depKey(d), d]))
  const addedDeps: NormalizedDependency[] = []
  const removedDeps: NormalizedDependency[] = []
  const changedDeps: Array<{ name: string; kind: string; from: string; to: string }> = []

  for (const [key, dep] of toDeps) {
    const prev = fromDeps.get(key)
    if (!prev) {
      addedDeps.push(dep)
    } else if (prev.requirement !== dep.requirement) {
      changedDeps.push({ name: dep.name, kind: dep.kind, from: prev.requirement, to: dep.requirement })
    }
  }
  for (const [key, prev] of fromDeps) {
    if (!toDeps.has(key)) removedDeps.push(prev)
  }

  const fromBytes = totalBytesOf(fromRel.files)
  const toBytes = totalBytesOf(toRel.files)

  return formatToolSuccess({
    format: pkg.format,
    name: pkg.name,
    sameVersion: fromRel.version === toRel.version,
    from: {
      version: fromRel.version,
      resolvedVia: fromResolved.resolvedVia,
      createdAt: fromRel.createdAt,
      publisher: fromRel.publisher,
      yanked: Boolean(fromRel.yanked),
      fileCount: fromRel.files.length,
      totalBytes: fromBytes,
    },
    to: {
      version: toRel.version,
      resolvedVia: toResolved.resolvedVia,
      createdAt: toRel.createdAt,
      publisher: toRel.publisher,
      yanked: Boolean(toRel.yanked),
      fileCount: toRel.files.length,
      totalBytes: toBytes,
    },
    sizeDelta: toBytes - fromBytes,
    files: {
      added: addedFiles,
      removed: removedFiles,
      changed: changedFiles,
      unchanged: unchangedFiles.sort(),
    },
    dependencies: {
      added: addedDeps,
      removed: removedDeps,
      changed: changedDeps,
    },
  })
}

export async function runResolveDependencies(
  args: Record<string, unknown>,
  registryFor: RegistryProvider,
): Promise<McpToolResult> {
  rejectUnknownKeys(args, ['dependencies'])
  const rawDeps = args.dependencies
  if (!Array.isArray(rawDeps) || rawDeps.length === 0 || rawDeps.length > MAX_RESOLVE_ITEMS) {
    throw new McpRpcError(
      JSON_RPC_ERRORS.INVALID_PARAMS,
      `Invalid "dependencies": expected an array of 1-${MAX_RESOLVE_ITEMS} items.`,
    )
  }

  const parsedSpecs: Array<{ format: Format; name: string; version?: string }> = []
  for (let i = 0; i < rawDeps.length; i += 1) {
    const item = rawDeps[i]
    if (!isRecord(item)) {
      throw new McpRpcError(
        JSON_RPC_ERRORS.INVALID_PARAMS,
        `Invalid "dependencies[${i}]": expected an object.`,
      )
    }
    rejectUnknownKeys(item, ['format', 'name', 'version'])
    parsedSpecs.push({
      format: parseFormat(item.format, `dependencies[${i}].format`),
      name: parsePackageName(item.name, `dependencies[${i}].name`),
      version: parseOptionalVersionOrTag(item.version, `dependencies[${i}].version`),
    })
  }

  const resolvedItems = await mapBounded(
    parsedSpecs,
    async (spec) => {
      try {
        const { registry, pkg } = await getReadablePackage(registryFor, spec.format, spec.name)
        const resolved = resolveRelease(pkg, spec.version)
        if (!resolved) {
          return {
            ok: false,
            format: spec.format,
            name: spec.name,
            requestedVersion: spec.version ?? null,
            error: spec.version ? `Version or tag "${spec.version}" not found.` : 'Package has no releases.',
          }
        }
        const { release, resolvedVia, matchedTag } = resolved
        const primaryFile = release.files[0] ?? null
        return {
          ok: true,
          format: pkg.format,
          requestedName: spec.name,
          name: pkg.name,
          requestedVersion: spec.version ?? null,
          resolvedVersion: release.version,
          resolvedVia,
          matchedTag,
          yanked: Boolean(release.yanked),
          createdAt: release.createdAt,
          fileCount: release.files.length,
          totalBytes: totalBytesOf(release.files),
          primaryFile: primaryFile
            ? {
                name: primaryFile.name,
                size: primaryFile.size,
                sha256: primaryFile.sha256.toLowerCase(),
                sha256Sri: sha256ToSri(primaryFile.sha256),
                downloadUrl: downloadUrlFor(pkg.format, registry.base, pkg.name, release, primaryFile),
              }
            : null,
        }
      } catch (err) {
        if (err instanceof HttpError && (err.status === 401 || err.status === 413)) {
          throw err
        }
        const message = err instanceof ToolExecutionError ? err.message : 'Unable to resolve dependency.'
        return {
          ok: false,
          format: spec.format,
          name: spec.name,
          requestedVersion: spec.version ?? null,
          error: message,
        }
      }
    },
    2,
  )

  let resolvedCount = 0
  let yankedCount = 0
  for (const item of resolvedItems) {
    if (item.ok) {
      resolvedCount += 1
      if ('yanked' in item && item.yanked) yankedCount += 1
    }
  }

  return formatToolSuccess({
    total: resolvedItems.length,
    resolved: resolvedCount,
    failed: resolvedItems.length - resolvedCount,
    yanked: yankedCount,
    results: resolvedItems,
  })
}
