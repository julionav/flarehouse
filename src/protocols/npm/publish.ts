import { Predicate, Result, Schema } from 'effect'
import semver from 'semver'
import type { PackageInfo, Registry } from '../../contract.ts'
import { HttpError } from '../../contract.ts'
import { decodeBase64, isReservedName, jsonResponse } from './http.ts'
import { readPublish } from './envelope'
import { canonicalTarballFilename, validateDistTag, validatePackageName, validateSemver } from './path.ts'
import { validateTarballAndIntegrity } from './tarball.ts'

const MAX_README_CHARS = 512 * 1024

const AttachmentSchema = Schema.Struct({
  content_type: Schema.optionalKey(Schema.String),
  data: Schema.NonEmptyString,
  length: Schema.optionalKey(Schema.Int),
})

const PublishBodySchema = Schema.Struct({
  _id: Schema.optionalKey(Schema.NonEmptyString),
  name: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String),
  readme: Schema.optionalKey(Schema.String),
  readmeFilename: Schema.optionalKey(Schema.String),
  'dist-tags': Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  versions: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
  _attachments: Schema.optionalKey(Schema.Record(Schema.String, AttachmentSchema)),
})

const decodePublishBody = Schema.decodeUnknownResult(PublishBodySchema)

const INSTALL_HOOKS = ['preinstall', 'install', 'postinstall'] as const

function stableJsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== typeof b) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!stableJsonEqual(a[i], b[i])) return false
    return true
  }
  if (typeof a === 'object') {
    const recA = a as Record<string, unknown>
    const recB = b as Record<string, unknown>
    const keysA = Object.keys(recA)
    const keysB = Object.keys(recB)
    if (keysA.length !== keysB.length) return false
    for (const key of keysA) {
      if (!Object.hasOwn(recB, key) || !stableJsonEqual(recA[key], recB[key])) return false
    }
    return true
  }
  return false
}

function verifyTarballManifestConsistency(
  tarPkg: Record<string, unknown>,
  manifest: Record<string, unknown>,
): void {
  const tarScripts = tarPkg.scripts
  if (Predicate.isObject(tarScripts)) {
    const manScripts = Predicate.isObject(manifest.scripts) ? manifest.scripts : undefined
    for (const hook of INSTALL_HOOKS) {
      const tarCmd = tarScripts[hook]
      if (Predicate.isString(tarCmd) && tarCmd.trim().length > 0) {
        if (!manScripts || manScripts[hook] !== tarCmd) {
          throw new HttpError(400, 'Tarball package.json install scripts do not match published manifest')
        }
      }
    }
  }
  for (const field of [
    'bin',
    'dependencies',
    'optionalDependencies',
    'peerDependencies',
    'bundledDependencies',
    'bundleDependencies',
  ] as const) {
    if (tarPkg[field] !== undefined && !stableJsonEqual(tarPkg[field], manifest[field])) {
      throw new HttpError(400, `Tarball package.json ${field} does not match published manifest`)
    }
  }
}

function detectInstallScript(manifest: Record<string, unknown>, hasBindingGyp: boolean): boolean {
  if (hasBindingGyp || manifest.hasInstallScript === true) return true
  const scripts = manifest.scripts
  if (!Predicate.isObject(scripts)) return false
  for (const hook of INSTALL_HOOKS) {
    const cmd = scripts[hook]
    if (Predicate.isString(cmd) && cmd.trim().length > 0) return true
  }
  return false
}

function extractExpectedDist(manifest: Record<string, unknown>): {
  readonly shasum?: string | undefined
  readonly integrity?: string | undefined
} {
  const rawDist = manifest.dist
  if (!Predicate.isObject(rawDist)) return {}
  let shasum: string | undefined
  let integrity: string | undefined
  if (rawDist.shasum !== undefined) {
    if (!Predicate.isString(rawDist.shasum) || !/^[a-fA-F0-9]{40}$/.test(rawDist.shasum)) {
      throw new HttpError(400, 'Invalid dist.shasum format')
    }
    shasum = rawDist.shasum
  }
  if (rawDist.integrity !== undefined) {
    if (!Predicate.isString(rawDist.integrity) || rawDist.integrity.trim().length === 0) {
      throw new HttpError(400, 'Invalid dist.integrity format')
    }
    integrity = rawDist.integrity
  }
  return { shasum, integrity }
}

function buildCleanMetadata(
  manifest: Record<string, unknown>,
  topLevel: {
    readonly readme?: string | undefined
    readonly readmeFilename?: string | undefined
  },
  verifiedDist: {
    readonly shasum: string
    readonly integrity: string
    readonly fileCount: number
    readonly unpackedSize: number
  },
  hasInstallScript: boolean,
  hasShrinkwrap: boolean,
): Record<string, unknown> {
  const clean: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(manifest)) {
    if (isReservedName(key) || key === 'dist') continue
    clean[key] = value
  }

  if (clean.readme === undefined && topLevel.readme !== undefined) {
    clean.readme = topLevel.readme
  }
  if (clean.readmeFilename === undefined && topLevel.readmeFilename !== undefined) {
    clean.readmeFilename = topLevel.readmeFilename
  }
  if (Predicate.isString(clean.readme) && clean.readme.length > MAX_README_CHARS) {
    throw new HttpError(413, 'Package readme exceeds maximum allowed size')
  }

  if (hasInstallScript) {
    clean.hasInstallScript = true
  }
  if (hasShrinkwrap) {
    clean._hasShrinkwrap = true
  }

  clean.dist = verifiedDist
  return clean
}

export async function handlePublish(
  request: Request,
  registry: Registry,
  routeName: string,
): Promise<Response> {
  // Enforce publish grant before reading or decompressing any payload bytes
  registry.require('publish', routeName)

  const { raw, file, marker } = await readPublish(request, registry)
  const decoded = decodePublishBody(raw)
  if (Result.isFailure(decoded)) {
    throw new HttpError(400, 'Invalid npm publish payload')
  }
  const body = decoded.success

  const bodyName = validatePackageName(body.name)
  if (bodyName !== routeName) {
    throw new HttpError(400, 'Package name in body does not match URL path')
  }
  if (body._id !== undefined && body._id !== routeName) {
    throw new HttpError(400, 'Package _id does not match URL path')
  }

  const attachments = body._attachments
  if (!attachments || Object.keys(attachments).length === 0) {
    throw new HttpError(405, 'Published versions are immutable in Flarehouse; use dist-tags or yank instead')
  }

  const versionKeys = Object.keys(body.versions)
  if (versionKeys.length !== 1) {
    throw new HttpError(400, 'Exactly one version must be published per request')
  }
  const version = validateSemver(versionKeys[0]!)
  const manifest = body.versions[version]!

  if (manifest.name !== routeName || manifest.version !== version) {
    throw new HttpError(400, 'Version manifest name or version mismatch')
  }
  if (manifest._id !== undefined && manifest._id !== `${routeName}@${version}`) {
    throw new HttpError(400, 'Version manifest _id mismatch')
  }

  const canonicalFilename = canonicalTarballFilename(routeName, version)
  const scopedAttachmentKey = `${routeName}-${version}.tgz`
  const attachmentKeys = Object.keys(attachments)
  if (attachmentKeys.length !== 1) {
    throw new HttpError(400, 'Exactly one tarball attachment is required')
  }
  const attachmentKey = attachmentKeys[0]!
  if (attachmentKey !== canonicalFilename && attachmentKey !== scopedAttachmentKey) {
    throw new HttpError(400, 'Tarball attachment name does not match package and version')
  }

  const attachment = attachments[attachmentKey]!
  if (file && attachment.data !== marker) throw new HttpError(400, 'Ambiguous tarball attachment')
  const tarballBytes = file ?? decodeBase64(attachment.data, registry.uploadLimit)
  if (attachment.length !== undefined && attachment.length !== tarballBytes.byteLength) {
    throw new HttpError(400, 'Tarball attachment length does not match decoded bytes')
  }

  // Validate dist-tags: only tags pointing to the version being published are permitted on PUT
  const incomingTags: Record<string, string> = {}
  const hasExplicitDistTags = body['dist-tags'] !== undefined
  if (body['dist-tags'] !== undefined) {
    for (const [rawTag, tagVersion] of Object.entries(body['dist-tags'])) {
      const tag = validateDistTag(rawTag)
      if (tagVersion !== version) {
        throw new HttpError(400, 'Publish dist-tags must reference the version being published')
      }
      incomingTags[tag] = version
    }
  } else {
    incomingTags.latest = version
  }

  const expectedDist = extractExpectedDist(manifest)
  const validated = await validateTarballAndIntegrity(tarballBytes, routeName, version, expectedDist, {
    maxUnpackedBytes: registry.unpackedLimit,
  })
  verifyTarballManifestConsistency(validated.packageJson, manifest)

  const hasInstallScript =
    detectInstallScript(manifest, validated.hasBindingGyp) ||
    detectInstallScript(validated.packageJson, false)
  const metadata = buildCleanMetadata(
    manifest,
    { readme: body.readme, readmeFilename: body.readmeFilename },
    {
      shasum: validated.shasum,
      integrity: validated.integrity,
      fileCount: validated.fileCount,
      unpackedSize: validated.unpackedSize,
    },
    hasInstallScript,
    validated.hasShrinkwrap || manifest._hasShrinkwrap === true,
  )

  const tagUpdater =
    Object.keys(incomingTags).length > 0 || !hasExplicitDistTags
      ? (current: PackageInfo): Record<string, string> => {
          const nextTags: Record<string, string> = { ...current.tags }
          for (const [tag, tagVersion] of Object.entries(incomingTags)) {
            if (tag === 'latest') {
              const currentLatest = current.tags.latest
              if (
                currentLatest !== undefined &&
                semver.valid(currentLatest) !== null &&
                semver.lt(tagVersion, currentLatest)
              ) {
                continue
              }
            }
            nextTags[tag] = tagVersion
          }
          return nextTags
        }
      : undefined

  await registry.publish({
    name: routeName,
    version,
    metadata,
    files: [
      {
        name: canonicalFilename,
        data: tarballBytes,
        contentType: 'application/octet-stream',
      },
    ],
    ...(tagUpdater ? { tags: tagUpdater } : {}),
  })

  return jsonResponse({ ok: true, id: routeName, version }, 201)
}
