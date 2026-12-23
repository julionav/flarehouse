import { formats, HttpError, type Format, type PackageInfo } from '../contract'
import { entries, mapBounded, readDocument, type Entry, type Store } from '../storage/store'
import { grants, type Identity } from './access'
import { npmSnapshot, documentSize } from './snapshots'
import { packageName } from './http'

export const packagePrefix = (format: Format) => 'packages/' + format + '/'
export const packageKey = (format: Format, name: string) => packagePrefix(format) + packageName(name)
const root = 'packages/'
const maxPageBytes = 4 * 1024 * 1024
const maxIndexBytes = 12 * 1024 * 1024

// Multi-part Go releases become visible together in all clients, including the API and MCP.
export function visiblePackage(doc: PackageInfo | null): PackageInfo | null {
  if (doc?.format !== 'go') return doc
  const releases = doc.releases.filter((r) =>
    ['info', 'mod', 'zip'].every((ext) => r.files.some((f) => f.name === r.version + '.' + ext)),
  )
  return releases.length ? { ...doc, releases } : null
}

function splitKey(key: string) {
  const separator = key.indexOf('/', root.length)
  const format = key.slice(root.length, separator) as Format
  if (!formats.includes(format) || separator < 0) throw new HttpError(400, 'Invalid package cursor')
  return { format, name: packageName(key.slice(separator + 1)) }
}
function readable(key: string, user: Identity) {
  const { name, format } = splitKey(key)
  return grants(user, 'read', format, name)
}

// Keep listings in storage order. Exact grants use a point read, and prefix grants
// scan only the corresponding directory. Authorization is checked again on every key.
type Scan = { key: string; exact: boolean }
function scopes(user: Identity, format?: Format): Scan[] {
  const full = { key: format ? packagePrefix(format) : root, exact: false }
  if (user.owner) return [full]
  const candidates = new Map<string, Scan>()
  for (const grant of user.grants) {
    if (!grant.actions.includes('read') || (format && grant.format !== '*' && grant.format !== format))
      continue
    if (grant.format === '*' && grant.pattern === '*') return [full]
    const selected = format ? [format] : grant.format === '*' ? formats : [grant.format]
    for (const fmt of selected) {
      const exact = !grant.pattern.endsWith('*')
      const key = packagePrefix(fmt) + (exact ? grant.pattern : grant.pattern.slice(0, -1))
      candidates.set(key, { key, exact })
    }
  }
  const ordered = [...candidates.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  const result: Scan[] = []
  let covering: string | undefined
  for (const item of ordered) {
    if (covering && item.key.startsWith(covering)) continue
    if (!item.exact) covering = item.key
    result.push(item)
  }
  return result
}

async function* permittedEntries(store: Store, user: Identity, format?: Format, after?: string) {
  for (const { key, exact } of scopes(user, format)) {
    if (exact) {
      if ((!after || key > after) && readable(key, user)) yield { key }
      continue
    }
    if (after && after > key && !after.startsWith(key)) continue
    const resume = after?.startsWith(key) ? after : undefined
    for await (const entry of entries(store, key, resume)) {
      if (!entry.key.startsWith(key) || (after && entry.key <= after) || !readable(entry.key, user)) continue
      yield entry
    }
  }
}

async function record(store: Store, entry: Entry) {
  let pkg: PackageInfo | undefined
  if (entry.key.startsWith('packages/npm/') && store.getIfChanged)
    pkg = (await npmSnapshot(store, entry.key, entry))?.value
  else {
    const inline = entry.inline
    pkg = inline
      ? (JSON.parse(inline) as PackageInfo)
      : (await readDocument<PackageInfo>(store, entry.key))?.value
  }
  if (!pkg) return null
  if (packageKey(pkg.format, pkg.name) !== entry.key) throw new HttpError(503, 'Inconsistent package record')
  return visiblePackage(pkg)
}

// Registry protocols that expose a whole index expect their own pagination and search.
// Bound the amount we materialize per call, independent of the number of hidden packages.
export async function indexPackages(
  store: Store,
  user: Identity,
  format: Format,
  charge?: (size: number) => void,
  checkBudget?: () => void,
) {
  const rows: PackageInfo[] = []
  let bytes = 0
  const pending: Entry[] = []
  async function flush() {
    checkBudget?.()
    const docs = await mapBounded(pending.splice(0), (entry) => record(store, entry), 2)
    for (const doc of docs)
      if (doc) {
        const size = documentSize(doc)
        charge?.(size)
        bytes += size
        if (bytes > maxIndexBytes)
          throw new HttpError(413, 'Package index too large. Narrow the read grant or use the paged catalog.')
        rows.push(doc)
      }
  }
  for await (const entry of permittedEntries(store, user, format)) {
    checkBudget?.()
    pending.push(entry)
    if (pending.length === 4) await flush()
  }
  if (pending.length) await flush()
  return rows
}

// Only a previously visible key is returned as a cursor. Storage cursors could expose
// names outside a token's grants. Re-check permissions even when resuming a page.
export async function catalog(store: Store, user: Identity, params: URLSearchParams) {
  const cursor = params.get('cursor')
  const limit = Number(params.get('limit') ?? '100')
  if (!Number.isInteger(limit) || limit < 1 || limit > 250) throw new HttpError(400, 'Invalid page size')
  const after = cursor ? root + cursor : undefined
  if (after && !readable(after, user)) throw new HttpError(403, 'Forbidden cursor')
  const packages: PackageInfo[] = []
  let last: string | undefined
  let bytes = 0
  let rawBytes = 0
  for await (const entry of permittedEntries(store, user, undefined, after)) {
    if (last && packages.length >= limit && !entry.key.startsWith('packages/go/')) {
      return { packages, cursor: last }
    }
    if (last && entry.size !== undefined && rawBytes + entry.size > maxIndexBytes) {
      return { packages, cursor: last }
    }
    const doc = await record(store, entry)
    if (!doc) continue
    rawBytes += entry.size ?? documentSize(doc)
    const releases = doc.releases.map((r) => ({ ...r, metadata: {} }))
    const summary = { ...doc, releases }
    bytes += new TextEncoder().encode(JSON.stringify(summary)).length
    if (last && (packages.length >= limit || bytes > maxPageBytes || rawBytes > maxIndexBytes))
      return { packages, cursor: last }
    last = entry.key.slice(root.length)
    packages.push(summary)
  }
  return { packages }
}
