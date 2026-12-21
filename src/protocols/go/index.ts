import { inspectZip, extractZipEntry } from '../../core/zip'
import { prerelease, rcompare, valid } from 'semver'
import { Option, Schema } from 'effect'
import { HttpError, type Adapter } from '../../contract'
import type { Artifact } from '../../core/files'
import { packageName, readBytes } from '../../core/http'

const info = Schema.decodeUnknownOption(Schema.Struct({ Version: Schema.String, Time: Schema.String }))
const types = { mod: 'text/plain; charset=utf-8', zip: 'application/zip', info: 'application/json' }
type Kind = keyof typeof types
const pseudo = /-\d{14}-[a-f0-9]{12}$|\.\d{14}-[a-f0-9]{12}$/

function unescapeGo(input: string) {
  if (/[A-Z]|!(?![a-z])/.test(input)) throw new HttpError(400, 'Use Go path escaping')
  return input.replace(/!([a-z])/g, (_, lower: string) => lower.toUpperCase())
}
function moduleName(raw: string) {
  const name = packageName(unescapeGo(raw))
  const [host, ...rest] = name.split('/')
  if (
    !/^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+$/.test(host) ||
    name.includes('..') ||
    rest.some((part) => !/^[A-Za-z0-9_~-][A-Za-z0-9_.~-]*$/.test(part) || part.endsWith('.'))
  ) {
    throw new HttpError(400, 'Invalid module path')
  }
  return name
}
function versionOf(name: string, raw: string) {
  const v = unescapeGo(raw)
  const standard = v.replace(/\+incompatible$/, '')
  const pathVersion = /\/v(\d+)$/.exec(name)
  if (pathVersion && (pathVersion[1].startsWith('0') || pathVersion[1] === '1' || standard !== v))
    throw new HttpError(400, 'Invalid module suffix')
  const suffix = pathVersion ?? /^gopkg\.in\/.+\.v(\d+)$/.exec(name)
  const major = Number(standard.slice(1).split('.')[0])
  if (
    !standard.startsWith('v') ||
    valid(standard) !== standard.slice(1) ||
    (suffix ? major !== Number(suffix[1]) : major >= 2 && v === standard)
  )
    throw new HttpError(400, 'Invalid module version')
  return v
}

async function checkZip(raw: Artifact, name: string, version: string, unpackedLimit: number) {
  const prefix = name + '@' + version + '/'
  let mod: Uint8Array | undefined
  for (const entry of await inspectZip(raw, 10000, unpackedLimit)) {
    const path = entry.name.slice(prefix.length)
    if (
      !entry.name.startsWith(prefix) ||
      !path ||
      path.includes('//') ||
      (/(^|\/)go\.mod$/i.test(path) && path !== 'go.mod') ||
      /(^|\/)vendor\//.test(path) ||
      /[:*?"<>|]/.test(path)
    ) {
      throw new HttpError(400, 'Invalid Go archive entry')
    }
    if (path === 'go.mod') {
      mod = await extractZipEntry(raw, entry, 1024 * 1024)
      checkText(mod, name, version, 'mod')
    }
  }
  return mod
}

function checkText(data: Uint8Array, name: string, version: string, kind: 'mod' | 'info') {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch {
    throw new HttpError(400, 'Invalid UTF-8 module file')
  }
  if (kind === 'mod') {
    const lines = [...text.matchAll(/^[\t ]*module[\t ]+("[^"\r\n]+"|[^\s]+)[\t ]*(?:\/\/.*)?$/gm)]
    if (lines.length !== 1 || (lines[0][1] !== name && lines[0][1] !== JSON.stringify(name))) {
      throw new HttpError(400, 'go.mod module does not match')
    }
  } else {
    const parsed = info(JSON.parse(text))
    if (
      Option.isNone(parsed) ||
      parsed.value.Version !== version ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(parsed.value.Time) ||
      !Number.isFinite(Date.parse(parsed.value.Time))
    ) {
      throw new HttpError(400, 'Invalid version information')
    }
  }
}

export const handle: Adapter = async (request, registry) => {
  const path = registry.path
    .split('/')
    .map((raw) => {
      const part = decodeURIComponent(raw)
      if (part.includes('/')) throw new HttpError(400, 'Encoded separator')
      return part
    })
    .join('/')
  const found = /^\/(.+)\/(?:@v\/(list|(.+)\.(info|mod|zip))|(@latest))$/.exec(path)
  if (!found) throw new HttpError(404, 'Unknown module route')
  const name = moduleName(found[1])
  const rawVersion = found[3]
  const kind = found[4] as Kind
  if (request.method === 'PUT' && rawVersion) {
    registry.require('publish', name)
    const version = versionOf(name, rawVersion)
    const data =
      kind === 'zip'
        ? await registry.ingest(request)
        : await readBytes(request, kind === 'mod' ? 1024 * 1024 : 65536)
    const files = [{ name: version + '.' + kind, data, contentType: types[kind] }]
    if (kind === 'zip') {
      const embedded = await checkZip(data, name, version, registry.unpackedLimit)
      // Add the embedded module atomically. A separately submitted .mod must be byte-identical.
      if (embedded)
        files.push({ name: version + '.mod', data: new Uint8Array(embedded), contentType: types.mod })
    } else if (data instanceof Uint8Array) checkText(data, name, version, kind)
    await registry.publish({ name, version, append: true, files })
    return Response.json({ ok: true }, { status: 201 })
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') throw new HttpError(405, 'Unsupported method')
  const doc = await registry.get(name)
  if (!doc) throw new HttpError(404, 'Module not found')
  const releases = doc.releases
  if (rawVersion) {
    const version = versionOf(name, rawVersion)
    if (!releases.some((r) => r.version === version)) throw new HttpError(404, 'Unknown version')
    return registry.download(name, version, version + '.' + kind)
  }
  const versions = releases
    .filter((r) => !r.yanked)
    .map((r) => r.version)
    .sort(rcompare)
  if (found[5]) {
    const v = versions.find((v) => !prerelease(v)) ?? versions.find((v) => !pseudo.test(v)) ?? versions[0]
    if (!v) throw new HttpError(404, 'No available release')
    return registry.download(name, v, v + '.info')
  }
  const listed = versions.filter((v) => !pseudo.test(v))
  return new Response(listed.length ? listed.join('\n') + '\n' : '', {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
}
