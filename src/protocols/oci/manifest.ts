import { Option, Predicate, Schema } from 'effect'
import type { PackageInfo, Release } from '../../contract.ts'
import { hex } from '../../core/http.ts'
import { OciError } from './errors.ts'
import { isReservedSegment } from './route.ts'

export const OCI_MANIFEST_MEDIA_TYPE = 'application/vnd.oci.image.manifest.v1+json'
export const DOCKER_MANIFEST_V2_MEDIA_TYPE = 'application/vnd.docker.distribution.manifest.v2+json'
export const OCI_INDEX_MEDIA_TYPE = 'application/vnd.oci.image.index.v1+json'
export const DOCKER_MANIFEST_LIST_MEDIA_TYPE = 'application/vnd.docker.distribution.manifest.list.v2+json'

export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024
const MAX_DESCRIPTORS = 1024
const MAX_JSON_DEPTH = 64
const MAX_ANNOTATIONS = 256
const MAX_ANNOTATION_KEY_LENGTH = 256
const MAX_ANNOTATION_VALUE_LENGTH = 4096

const IMAGE_MEDIA_TYPES = new Set<string>([OCI_MANIFEST_MEDIA_TYPE, DOCKER_MANIFEST_V2_MEDIA_TYPE])
const INDEX_MEDIA_TYPES = new Set<string>([OCI_INDEX_MEDIA_TYPE, DOCKER_MANIFEST_LIST_MEDIA_TYPE])

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/
const MEDIA_TYPE_PATTERN = /^[\x21-\x7e]{1,200}$/

const AnnotationsSchema = Schema.Record(Schema.String, Schema.String)

const PlatformSchema = Schema.Struct({
  architecture: Schema.NonEmptyString,
  os: Schema.NonEmptyString,
  'os.version': Schema.optionalKey(Schema.String),
  'os.features': Schema.optionalKey(Schema.Array(Schema.String)),
  variant: Schema.optionalKey(Schema.String),
  features: Schema.optionalKey(Schema.Array(Schema.String)),
})

const DescriptorSchema = Schema.Struct({
  mediaType: Schema.String.check(Schema.isPattern(MEDIA_TYPE_PATTERN)),
  digest: Schema.String.check(Schema.isPattern(DIGEST_PATTERN)),
  size: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  ),
  annotations: Schema.optionalKey(AnnotationsSchema),
  artifactType: Schema.optionalKey(Schema.String.check(Schema.isPattern(MEDIA_TYPE_PATTERN))),
  data: Schema.optionalKey(Schema.String),
  platform: Schema.optionalKey(PlatformSchema),
})

const ImageManifestSchema = Schema.Struct({
  schemaVersion: Schema.Literal(2),
  mediaType: Schema.optionalKey(Schema.Literals([OCI_MANIFEST_MEDIA_TYPE, DOCKER_MANIFEST_V2_MEDIA_TYPE])),
  artifactType: Schema.optionalKey(Schema.String.check(Schema.isPattern(MEDIA_TYPE_PATTERN))),
  config: DescriptorSchema,
  layers: Schema.Array(DescriptorSchema).check(Schema.isMaxLength(MAX_DESCRIPTORS)),
  subject: Schema.optionalKey(DescriptorSchema),
  annotations: Schema.optionalKey(AnnotationsSchema),
})

const ImageIndexSchema = Schema.Struct({
  schemaVersion: Schema.Literal(2),
  mediaType: Schema.optionalKey(Schema.Literals([OCI_INDEX_MEDIA_TYPE, DOCKER_MANIFEST_LIST_MEDIA_TYPE])),
  artifactType: Schema.optionalKey(Schema.String.check(Schema.isPattern(MEDIA_TYPE_PATTERN))),
  manifests: Schema.Array(DescriptorSchema).check(Schema.isMaxLength(MAX_DESCRIPTORS)),
  subject: Schema.optionalKey(DescriptorSchema),
  annotations: Schema.optionalKey(AnnotationsSchema),
})

const decodeImageManifest = Schema.decodeUnknownOption(ImageManifestSchema)
const decodeImageIndex = Schema.decodeUnknownOption(ImageIndexSchema)

type Descriptor = typeof DescriptorSchema.Type

export interface ParsedManifest {
  readonly kind: 'image' | 'index'
  readonly mediaType: string
  readonly artifactType?: string
  readonly subject?: string
  readonly annotations?: Record<string, string>
  readonly blobRefs: readonly { readonly digest: string; readonly size: number }[]
  readonly manifestRefs: readonly { readonly digest: string; readonly size: number }[]
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })
const DESCRIPTOR_PARENT_KEYS = new Set(['config', 'layers', 'manifests', 'subject'])

function parseSafeJson(bytes: Uint8Array): Record<string, unknown> {
  let text: string
  try {
    text = UTF8_DECODER.decode(bytes)
  } catch {
    throw new OciError(400, 'MANIFEST_INVALID', 'Manifest must be valid UTF-8 JSON')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text, (key, value: unknown) => {
      if (key && isReservedSegment(key)) {
        throw new OciError(400, 'MANIFEST_INVALID', 'Forbidden property name in manifest')
      }
      return value
    })
  } catch (error) {
    if (error instanceof OciError) throw error
    throw new OciError(400, 'MANIFEST_INVALID', 'Invalid manifest JSON')
  }
  if (!Predicate.isObject(parsed) || Array.isArray(parsed)) {
    throw new OciError(400, 'MANIFEST_INVALID', 'Manifest must be a JSON object')
  }
  validateJsonTree(parsed)
  return parsed as Record<string, unknown>
}

const IMAGE_MANIFEST_KEYS = new Set([
  'schemaVersion',
  'mediaType',
  'artifactType',
  'config',
  'layers',
  'subject',
  'annotations',
])
const IMAGE_INDEX_KEYS = new Set([
  'schemaVersion',
  'mediaType',
  'artifactType',
  'manifests',
  'subject',
  'annotations',
])
const DESCRIPTOR_KEYS = new Set([
  'mediaType',
  'digest',
  'size',
  'annotations',
  'artifactType',
  'data',
  'platform',
])

function assertAllowedKeys(obj: unknown, allowed: ReadonlySet<string>, label: string): void {
  if (!Predicate.isObject(obj) || Array.isArray(obj)) return
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new OciError(400, 'MANIFEST_INVALID', `Unexpected property in ${label}`)
    }
  }
}

// Iterative single-pass depth, reserved-key, and case-insensitive external-URL rejection.
function validateJsonTree(root: unknown): void {
  const stack: Array<{ value: unknown; depth: number; inDescriptorContext: boolean }> = [
    { value: root, depth: 0, inDescriptorContext: true },
  ]
  while (stack.length > 0) {
    const { value, depth, inDescriptorContext } = stack.pop()!
    if (depth > MAX_JSON_DEPTH) {
      throw new OciError(400, 'MANIFEST_INVALID', 'Manifest nesting depth exceeded')
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        stack.push({ value: value[i], depth: depth + 1, inDescriptorContext })
      }
      continue
    }
    if (Predicate.isObject(value)) {
      const record = value as Record<string, unknown>
      for (const key of Object.keys(record)) {
        if (isReservedSegment(key)) {
          throw new OciError(400, 'MANIFEST_INVALID', 'Forbidden property name in manifest')
        }
        if (inDescriptorContext && key.toLowerCase() === 'urls' && record[key] !== undefined) {
          throw new OciError(400, 'MANIFEST_INVALID', 'External descriptor URLs are not permitted')
        }
        stack.push({
          value: record[key],
          depth: depth + 1,
          inDescriptorContext: inDescriptorContext && DESCRIPTOR_PARENT_KEYS.has(key),
        })
      }
    }
  }
}

function normalizeContentType(header: string | null): string | null {
  if (!header) return null
  const semi = header.indexOf(';')
  const base = (semi === -1 ? header : header.slice(0, semi)).trim().toLowerCase()
  return base.length > 0 ? base : null
}

function validateAnnotations(annotations?: Record<string, string>): Record<string, string> | undefined {
  if (!annotations) return undefined
  const entries = Object.entries(annotations)
  if (entries.length > MAX_ANNOTATIONS) {
    throw new OciError(400, 'MANIFEST_INVALID', 'Too many manifest annotations')
  }
  const clean: Record<string, string> = {}
  for (let i = 0; i < entries.length; i++) {
    const [key, value] = entries[i]!
    if (
      isReservedSegment(key) ||
      key.length === 0 ||
      key.length > MAX_ANNOTATION_KEY_LENGTH ||
      value.length > MAX_ANNOTATION_VALUE_LENGTH
    ) {
      throw new OciError(400, 'MANIFEST_INVALID', 'Invalid manifest annotation')
    }
    clean[key] = value
  }
  return clean
}

async function verifyDescriptor(descriptor: Descriptor): Promise<void> {
  if (descriptor.annotations) {
    validateAnnotations(descriptor.annotations)
  }
  if (descriptor.data === undefined) return
  if (
    descriptor.size > MAX_MANIFEST_BYTES ||
    descriptor.data.length > Math.ceil((MAX_MANIFEST_BYTES / 3) * 4) + 4
  ) {
    throw new OciError(400, 'SIZE_INVALID', 'Descriptor inline data exceeds limit')
  }
  let binary: string
  try {
    binary = atob(descriptor.data)
  } catch {
    throw new OciError(400, 'MANIFEST_INVALID', 'Invalid base64 data in descriptor')
  }
  if (binary.length !== descriptor.size) {
    throw new OciError(400, 'SIZE_INVALID', 'Descriptor inline data size mismatch')
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  const actual = `sha256:${await hex('SHA-256', bytes)}`
  if (actual !== descriptor.digest) {
    throw new OciError(400, 'DIGEST_INVALID', 'Descriptor inline data digest mismatch')
  }
}

export async function parseAndValidateManifest(
  rawBytes: Uint8Array,
  contentTypeHeader: string | null,
  manifestDigest: string,
): Promise<ParsedManifest> {
  const rawRecord = parseSafeJson(rawBytes)
  const headerType = normalizeContentType(contentTypeHeader)
  const bodyType = typeof rawRecord.mediaType === 'string' ? rawRecord.mediaType.trim().toLowerCase() : null

  if (bodyType && headerType && headerType !== bodyType) {
    throw new OciError(400, 'MANIFEST_INVALID', 'Content-Type does not match manifest mediaType')
  }

  const effectiveType = bodyType ?? headerType
  if (!effectiveType) {
    throw new OciError(400, 'MANIFEST_INVALID', 'Missing manifest media type')
  }

  if (IMAGE_MEDIA_TYPES.has(effectiveType)) {
    assertAllowedKeys(rawRecord, IMAGE_MANIFEST_KEYS, 'image manifest')
    assertAllowedKeys(rawRecord.config, DESCRIPTOR_KEYS, 'config descriptor')
    if (Array.isArray(rawRecord.layers)) {
      for (const layer of rawRecord.layers) assertAllowedKeys(layer, DESCRIPTOR_KEYS, 'layer descriptor')
    }
    if (rawRecord.subject !== undefined)
      assertAllowedKeys(rawRecord.subject, DESCRIPTOR_KEYS, 'subject descriptor')
    const decoded = decodeImageManifest(rawRecord)
    if (Option.isNone(decoded)) {
      throw new OciError(400, 'MANIFEST_INVALID', 'Invalid OCI/Docker image manifest')
    }
    const manifest = decoded.value
    await verifyDescriptor(manifest.config)
    for (let i = 0; i < manifest.layers.length; i++) {
      await verifyDescriptor(manifest.layers[i]!)
    }
    if (manifest.subject) {
      await verifyDescriptor(manifest.subject)
    }
    const artifactType = manifest.artifactType ?? manifest.config.mediaType
    const blobRefs: { readonly digest: string; readonly size: number }[] = [
      { digest: manifest.config.digest, size: manifest.config.size },
    ]
    for (let i = 0; i < manifest.layers.length; i++) {
      const layer = manifest.layers[i]!
      blobRefs.push({ digest: layer.digest, size: layer.size })
    }
    return {
      kind: 'image',
      mediaType: effectiveType,
      artifactType,
      subject: manifest.subject?.digest,
      annotations: validateAnnotations(manifest.annotations),
      blobRefs,
      manifestRefs: [],
    }
  }

  if (INDEX_MEDIA_TYPES.has(effectiveType)) {
    assertAllowedKeys(rawRecord, IMAGE_INDEX_KEYS, 'image index')
    if (Array.isArray(rawRecord.manifests)) {
      for (const child of rawRecord.manifests)
        assertAllowedKeys(child, DESCRIPTOR_KEYS, 'manifest descriptor')
    }
    if (rawRecord.subject !== undefined)
      assertAllowedKeys(rawRecord.subject, DESCRIPTOR_KEYS, 'subject descriptor')
    const decoded = decodeImageIndex(rawRecord)
    if (Option.isNone(decoded)) {
      throw new OciError(400, 'MANIFEST_INVALID', 'Invalid OCI/Docker image index')
    }
    const index = decoded.value
    const manifestRefs: { readonly digest: string; readonly size: number }[] = []
    for (let i = 0; i < index.manifests.length; i++) {
      const child = index.manifests[i]!
      if (child.digest === manifestDigest) {
        throw new OciError(400, 'MANIFEST_INVALID', 'Image index cannot reference itself')
      }
      await verifyDescriptor(child)
      manifestRefs.push({ digest: child.digest, size: child.size })
    }
    if (index.subject) {
      await verifyDescriptor(index.subject)
    }
    return {
      kind: 'index',
      mediaType: effectiveType,
      artifactType: index.artifactType,
      subject: index.subject?.digest,
      annotations: validateAnnotations(index.annotations),
      blobRefs: [],
      manifestRefs,
    }
  }

  throw new OciError(400, 'MANIFEST_INVALID', 'Unsupported manifest media type')
}

export function verifyReferencesInRepo(parsed: ParsedManifest, pkg: PackageInfo | null): void {
  const totalRefs = parsed.blobRefs.length + parsed.manifestRefs.length
  if (totalRefs === 0) return

  const releases = pkg?.releases ?? []
  let index: Map<string, Release> | undefined
  if (totalRefs > 4 && releases.length > 0) {
    index = new Map<string, Release>()
    for (let i = 0; i < releases.length; i++) {
      const release = releases[i]!
      index.set(release.version, release)
    }
  }

  const lookup = (version: string): Release | undefined => {
    if (index) return index.get(version)
    for (let i = 0; i < releases.length; i++) {
      if (releases[i]!.version === version) return releases[i]
    }
    return undefined
  }

  for (let i = 0; i < parsed.blobRefs.length; i++) {
    const ref = parsed.blobRefs[i]!
    const file = lookup(ref.digest)?.files.find((f) => f.name === 'blob')
    if (!file) {
      throw new OciError(400, 'MANIFEST_BLOB_UNKNOWN', `Referenced blob not found: ${ref.digest}`)
    }
    if (file.size !== ref.size || `sha256:${file.sha256}` !== ref.digest) {
      throw new OciError(400, 'MANIFEST_INVALID', `Referenced blob mismatch: ${ref.digest}`)
    }
  }

  for (let i = 0; i < parsed.manifestRefs.length; i++) {
    const ref = parsed.manifestRefs[i]!
    const file = lookup(ref.digest)?.files.find((f) => f.name === 'manifest')
    if (!file) {
      throw new OciError(400, 'MANIFEST_BLOB_UNKNOWN', `Referenced manifest not found: ${ref.digest}`)
    }
    if (file.size !== ref.size || `sha256:${file.sha256}` !== ref.digest) {
      throw new OciError(400, 'MANIFEST_INVALID', `Referenced manifest mismatch: ${ref.digest}`)
    }
  }
}
