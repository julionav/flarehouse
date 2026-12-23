import {
  HttpError,
  type FileInfo,
  type Format,
  type PackageInfo,
  type Publication,
  type Registry,
  type Release,
} from '../contract'
import { contention, mapBounded, readDocument, type Store } from '../storage/store'
import { grants, type Identity } from './access'
import { blobKey, download, type BlobCache } from './download'
import { packageName, segment } from './http'
import { StagedFile, UploadScope, sha256Of } from './files'
import { defaultUploadBytes, defaultUnpackedBytes } from './limits'
import { npmSnapshot, documentSize } from './snapshots'
import { uploads } from './uploads'
import { indexPackages, packageKey, visiblePackage } from './catalog'

const metadataLimit = 4 * 1024 * 1024
const now = () => new Date().toISOString()
export const mount = (format: Format) => (format === 'oci' ? '/v2' : '/' + format)

interface Options {
  store: Store
  budget?: { check?: () => void; metadata: (size: number) => void; download: (size: number) => void }
  cache?: BlobCache
  request: Request
  identity: Identity
  format: Format
  origin: string
  uploadLimit?: number
  unpackedLimit?: number | undefined
}

// Publish only after all immutable bytes are durable. CAS is the commit point for a complete version.
async function prepare(input: Publication, scope: UploadScope): Promise<FileInfo[]> {
  if (!input.files.length || input.files.length > 64) throw new HttpError(400, 'Invalid file count')
  const names = new Set<string>()
  let total = 0
  for (const file of input.files) {
    segment(file.name, 'filename')
    if (names.has(file.name)) throw new HttpError(400, 'Duplicate file')
    names.add(file.name)
    if (file.data instanceof StagedFile && file.data.scope !== scope)
      throw new HttpError(403, 'Invalid upload scope')
    total += file.data.byteLength
    if (total > scope.limit) throw new HttpError(413, 'Release exceeds upload budget')
    if (file.contentType && !/^[\x20-\x7e]{1,200}$/.test(file.contentType))
      throw new HttpError(400, 'Invalid content type')
  }
  return mapBounded(input.files, async ({ name, data, contentType }) => {
    const sha256 = await sha256Of(data)
    return {
      name,
      size: data.byteLength,
      sha256,
      contentType: contentType || 'application/octet-stream',
      ...(data instanceof StagedFile ? { blocks: data.layout } : {}),
    }
  })
}

async function mutate<T>(
  store: Store,
  format: Format,
  name: string,
  edit: (doc: PackageInfo) => { result: T; unchanged?: boolean },
  beforeCommit?: () => Promise<void>,
) {
  const key = packageKey(format, name)
  for (let attempt = 0; attempt < 12; attempt++) {
    const row = await readDocument<PackageInfo>(store, key)
    const doc: PackageInfo = row?.value ?? { format, name, releases: [], tags: {}, updatedAt: now() }
    const { result, unchanged } = edit(doc)
    if (unchanged) return result
    doc.updatedAt = now()
    const serialized = JSON.stringify(doc)
    if (serialized.length > metadataLimit || new TextEncoder().encode(serialized).length > metadataLimit) {
      throw new HttpError(413, 'Package metadata exceeded the limit')
    }
    // Validate against current metadata before staging bytes. Retries never stage the same data twice.
    if (attempt === 0 && beforeCommit) await beforeCommit()
    if (await store.put(key, serialized, row?.etag ?? null)) return result
    // Retry a short race immediately. Spread out sustained contention and return
    // Retry-After promptly when the final attempt loses.
    if (attempt > 1 && attempt < 11) {
      const delay = Math.floor(Math.random() * Math.min(250, 2 ** attempt))
      if (delay) await new Promise((r) => setTimeout(r, delay))
    }
  }
  return contention()
}

function assignTags(doc: PackageInfo, input: Publication, mayMove: boolean) {
  let changed = false
  for (const [tag, target] of Object.entries(input.tags?.(doc) ?? {})) {
    segment(tag, 'tag')
    if (target === doc.tags[tag]) continue
    if (target !== input.version) throw new HttpError(400, 'Invalid release tag')
    if (!mayMove) throw new HttpError(403, 'Tagging an existing release requires manage permission')
    doc.tags[tag] = input.version
    changed = true
  }
  return changed
}

function insert(
  doc: PackageInfo,
  input: Publication,
  files: FileInfo[],
  publisher: string,
  mayRetag: boolean,
  mayManage: boolean,
) {
  const version = input.version
  const existing = doc.releases.find((r) => r.version === version)
  if (existing) {
    const added = files.filter((file) => {
      const before = existing.files.find((f) => f.name === file.name)
      if (before && before.sha256 !== file.sha256) throw new HttpError(409, 'Files are immutable')
      return !before
    })
    if (!input.append && (added.length || existing.files.length !== files.length)) {
      throw new HttpError(409, 'Version already exists')
    }
    if (!added.length) {
      const changed = input.retagExisting && assignTags(doc, input, mayRetag)
      return { result: existing, unchanged: !changed }
    }
    if (existing.yanked && !mayManage) {
      throw new HttpError(403, 'Appending to a yanked release requires manage permission')
    }
    // A POM can arrive after its JAR. Additional files may add, but never replace, metadata.
    if (input.metadata) existing.metadata = { ...input.metadata, ...existing.metadata }
    existing.files.push(...added)
    return { result: existing }
  }
  const release: Release = { version, files, metadata: input.metadata ?? {}, publisher, createdAt: now() }
  assignTags(doc, input, true)
  doc.releases.push(release)
  return { result: release }
}

export function registry({
  store,
  request,
  identity,
  format,
  origin,
  cache,
  budget,
  uploadLimit = defaultUploadBytes,
  unpackedLimit = defaultUnpackedBytes,
}: Options): Registry {
  let active: UploadScope | undefined
  const scope = () =>
    (active ??= new UploadScope(
      store,
      uploadLimit,
      identity.owner ||
        identity.grants.some(
          (g) => (g.format === format || g.format === '*') && g.actions.includes('publish'),
        ),
      format,
    ))
  const path = new URL(request.url).pathname.slice(mount(format).length) || '/'
  const can: Registry['can'] = (action, name) => grants(identity, action, format, packageName(name))
  const require: Registry['require'] = (action, name) => {
    if (!can(action, name)) throw new HttpError(403, 'Insufficient package permissions')
  }
  // A protocol handler may check the same package for several descriptors or checksums.
  // Coalesce calls within this request. Cross-request snapshots require revalidation.
  const reads = new Map<string, Promise<PackageInfo | null>>()
  const get: Registry['get'] = async (name) => {
    require('read', name)
    budget?.check?.()
    const previous = reads.get(name)
    if (previous) return previous
    const key = packageKey(format, name)
    const pending = (format === 'npm' ? npmSnapshot(store, key) : readDocument<PackageInfo>(store, key)).then(
      (row) => {
        if (row && budget) budget.metadata(documentSize(row.value))
        else budget?.check?.()
        return visiblePackage(row?.value ?? null)
      },
    )
    reads.set(name, pending)
    return pending
  }
  const setTags: Registry['setTags'] = async (name, changes, expected) => {
    require('manage', name)
    const entries = Object.entries(changes)
    for (const [tag, version] of entries) {
      segment(tag, 'tag')
      if (version !== null) segment(version, 'version')
    }
    if (!entries.length) return
    await mutate(store, format, name, (doc) => {
      if (!doc.releases.length) throw new HttpError(404, 'Package not found')
      let changed = false
      const versions = new Map(doc.releases.map((r) => [r.version, r]))
      for (const [tag, version] of entries) {
        const current = doc.tags[tag] ?? null
        if (expected && current !== expected[tag])
          throw new HttpError(409, 'Tag changed. Refresh the package and try again.')
        if (current === version) continue
        if (version === null) delete doc.tags[tag]
        else {
          const release = versions.get(version)
          if (!release) throw new HttpError(404, 'Version not found')
          if (format === 'oci' && !release.files.some((f) => f.name === 'manifest'))
            throw new HttpError(400, 'Only manifests can be tagged')
          doc.tags[tag] = version
        }
        changed = true
      }
      return { result: undefined, unchanged: !changed }
    })
    reads.delete(name)
  }
  return {
    format,
    base: origin + mount(format),
    path,
    actor: identity.id,
    can,
    require,
    get,
    uploadLimit,
    unpackedLimit,
    ingest: (input, limit) => scope().ingest(input, limit),
    disposeUploads: async () => active?.dispose(),
    get uploads() {
      return uploads(store, { format, actor: identity.id, require, uploadLimit })
    },
    async list() {
      budget?.check?.()
      const docs = await indexPackages(store, identity, format, budget?.metadata, budget?.check)
      for (const doc of docs) if (!reads.has(doc.name)) reads.set(doc.name, Promise.resolve(doc))
      return docs
    },
    async publish(input) {
      require('publish', input.name)
      segment(input.version, 'version')
      if (input.append && !['pypi', 'maven', 'go', 'generic'].includes(format))
        throw new HttpError(400, 'Cannot extend releases')
      const files = await prepare(input, scope())
      const mayManage = can('manage', input.name)
      const mayRetag = !!input.retagExisting && mayManage
      const saved = await mutate(
        store,
        format,
        input.name,
        (doc) => insert(doc, input, files, identity.id, mayRetag, mayManage),
        async () => {
          const blobs = new Map(files.map((f, index) => [f.sha256, input.files[index].data]))
          await mapBounded(
            [...blobs],
            async ([digest, data]) => {
              if (data instanceof StagedFile) await data.persist()
              else await store.put(blobKey(digest), data, null)
            },
            2,
          )
        },
      )
      reads.delete(input.name)
      return saved
    },
    setTags,
    tag: (name, tag, version) => setTags(name, { [tag]: version }),
    async yank(name, version, yanked) {
      require('manage', name)
      await mutate(store, format, name, (doc) => {
        const release = doc.releases.find((v) => v.version === version)
        if (!release) throw new HttpError(404, 'Version not found')
        if (Boolean(release.yanked) === yanked) return { result: undefined, unchanged: true }
        release.yanked = yanked
        return { result: undefined }
      })
      reads.delete(name)
    },
    async download(name, version, filename) {
      require('read', name)
      budget?.check?.()
      const resolve = async () => {
        const doc = await get(name)
        return doc?.releases.find((r) => r.version === version)?.files.find((f) => f.name === filename)
      }
      if (budget) budget.download((await resolve())?.size ?? 0)
      return download(request, store, cache, format, name, version, filename, resolve)
    },
  }
}
