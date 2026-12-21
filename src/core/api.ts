import { Option, Schema } from 'effect'
import { formats, HttpError, type Format, type Registry } from '../contract'
import type { Store } from '../storage/store'
import { catalog } from './catalog'
import { Access, credentials, type Identity } from './access'
import { readJson, segment } from './http'
import { ReleaseChange } from '../release'
import { validateTag } from '../protocols/oci/route'
import { validateDistTag } from '../protocols/npm/path'

const asChange = Schema.decodeUnknownOption(ReleaseChange)

async function changeRelease(registry: Registry, input: ReleaseChange) {
  const { name, version, action, format, tag, previous } = input
  registry.require('read', name)
  registry.require('manage', name)
  segment(version, 'version')
  if (action === 'yank' || action === 'restore') {
    if (format === 'oci') throw new HttpError(400, 'Remove a manifest tag instead')
    if (format === 'go' && !(await registry.get(name))?.releases.some((r) => r.version === version))
      throw new HttpError(404, 'Version not found')
    await registry.yank(name, version, action === 'yank')
  } else {
    if (!tag || previous === undefined) throw new HttpError(400, 'Tag and previous target required')
    segment(tag, 'tag')
    if (format === 'npm') validateDistTag(tag)
    else if (format === 'oci') {
      try {
        validateTag(tag)
      } catch {
        throw new HttpError(400, 'Invalid OCI tag')
      }
    } else throw new HttpError(400, 'This format does not support tags')
    if (action === 'untag' && previous !== version)
      throw new HttpError(400, 'Only tags on the selected release can be removed')
    await registry.setTags(name, { [tag]: action === 'tag' ? version : null }, { [tag]: previous })
  }
  return Response.json({ ok: true })
}

const loginInput = Schema.decodeUnknownOption(Schema.Struct({ token: Schema.String }))
const asFormat = Schema.decodeUnknownOption(Schema.Literals(formats))

export async function consoleApi(
  request: Request,
  access: Access,
  store: Store,
  make: (format: Format, identity: Identity) => Registry,
) {
  const url = new URL(request.url)
  const path = url.pathname
  const method = request.method
  const mutation = method !== 'GET' && method !== 'HEAD'
  const secure = url.protocol === 'https:'
  const cookie = secure ? '__Host-flarehouse' : 'flarehouse-dev'
  const sid =
    request.headers
      .get('cookie')
      ?.split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith(cookie + '='))
      ?.slice(cookie.length + 1) ?? ''
  const setCookie = (value: string) => ({
    'Set-Cookie':
      cookie +
      '=' +
      value +
      '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' +
      (value ? '28800' : '0') +
      (secure ? '; Secure' : ''),
  })
  const explicit = request.headers.has('authorization')
  if (mutation && (!explicit || path === '/api/session')) {
    if (
      request.headers.get('origin') !== url.origin ||
      request.headers.get('x-flarehouse-client') !== 'web'
    ) {
      throw new HttpError(403, 'Same-origin console request required')
    }
  }
  if (path === '/api/session' && method === 'POST') {
    const input = loginInput(await readJson(request, 2048))
    if (Option.isNone(input)) throw new HttpError(400, 'Enter a token')
    const { identity, sid: newSid } = await access.login(input.value.token)
    if (sid) await access.logout(sid)
    return Response.json(identity, { headers: setCookie(newSid) })
  }
  if (path === '/api/session' && method === 'DELETE') {
    await access.logout(sid)
    return Response.json({ ok: true }, { headers: setCookie('') })
  }
  const user = explicit ? await access.identify(credentials(request)) : await access.session(sid)
  if (path === '/api/session' && method === 'GET') return Response.json(user)
  if (path === '/api/tokens' || path.startsWith('/api/tokens/')) {
    if (!user.owner) throw new HttpError(403, 'Only the owner can manage tokens')
    if (path === '/api/tokens') {
      if (method === 'GET') return Response.json({ tokens: await access.list() })
      if (method === 'POST')
        return Response.json(await access.create(await readJson(request, 32 * 1024)), { status: 201 })
    } else if (method === 'DELETE') {
      await access.revoke(path.slice('/api/tokens/'.length))
      return Response.json({ ok: true })
    }
  }
  if (path === '/api/release' && method === 'PUT') {
    const input = asChange(await readJson(request, 4096))
    if (Option.isNone(input)) throw new HttpError(400, 'Invalid release change')
    return changeRelease(make(input.value.format, user), input.value)
  }
  if (path === '/api/packages' && method === 'GET') {
    return Response.json(await catalog(store, user, url.searchParams))
  }
  if ((path === '/api/package' || path === '/api/file') && !mutation) {
    const format = asFormat(url.searchParams.get('format'))
    if (Option.isNone(format)) throw new HttpError(400, 'Invalid package format')
    const registry = make(format.value, user)
    const name = url.searchParams.get('name') ?? ''
    if (path === '/api/file')
      return registry.download(
        name,
        url.searchParams.get('version') ?? '',
        url.searchParams.get('file') ?? '',
      )
    const pkg = await registry.get(name)
    if (!pkg) throw new HttpError(404, 'Package not found')
    return Response.json(pkg)
  }
  throw new HttpError(404, 'Unknown API route')
}
