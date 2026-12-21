import { afterEach, describe, expect, it } from 'vitest'
import { formats, type Format, type PackageInfo } from '../src/contract'
import { createServer } from '../src/server'
import { routes } from '../src/routes'
import { memoryStore } from '../src/storage/memory'
import { Access, randomSecret } from '../src/core/access'
import { fixture } from '../scripts/bench/fixtures'
import { buildPublishBody } from '../src/protocols/npm/test-utils'

const host = 'https://flarehouse.test'
const ownerKey = randomSecret()
const instances: Array<ReturnType<typeof createServer>> = []
afterEach(async () => {
  await Promise.all(instances.splice(0).map((x) => x.dispose()))
})

function client() {
  const store = memoryStore()
  const access = new Access(store, ownerKey)
  const server = createServer(store)
  instances.push(server)
  const call = (path: string, key?: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    if (key) headers.set('authorization', 'Bearer ' + key)
    return server.fetch(new Request(host + path, { ...init, headers }), { origin: host, ownerKey, ...routes })
  }
  async function issue(format: Format, pattern = '*', actions = ['read']) {
    return (await access.create({ name: 'client', expiresAt: null, grants: [{ format, pattern, actions }] }))
      .token
  }
  return { call, issue, store }
}
describe('Integrated protocol permissions', () => {
  it.each(formats)(
    'checks %s through the public dispatcher, console and private download URLs',
    async (format) => {
      const { call, issue } = client()
      const input = await fixture(format, 'public', crypto.getRandomValues(new Uint8Array(160)))
      const contributor = await issue(format, '*', ['read', 'publish', 'manage'])
      const reader = await issue(format)
      const outsider = await issue(format, 'other/*')
      for (const op of input.uploads) {
        const send = (token?: string) =>
          call(op.path, token, {
            method: op.method,
            body: op.body,
            headers: op.contentType ? { 'content-type': op.contentType } : {},
          })
        expect((await send()).status).toBe(401)
        expect((await send(reader)).status).toBe(403)
        const uploaded = await send(contributor)
        expect(uploaded.ok, await uploaded.text()).toBe(true)
      }
      expect((await call(input.metadata)).status).toBe(401)
      expect((await call(input.download)).status).toBe(401)
      expect([403, 404]).toContain((await call(input.download, outsider)).status)
      const response = await call(input.download, reader)
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toContain('no-store')
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(input.artifact)
      const result = await call('/api/packages', reader)
      const body = (await result.json()) as { packages: PackageInfo[] }
      expect(body.packages).toHaveLength(1)
      expect(body.packages[0].format).toBe(format)
      expect(body.packages[0].releases.every((r) => Object.keys(r.metadata).length === 0)).toBe(true)
      expect(await (await call('/api/packages', outsider)).json()).toEqual({ packages: [] })
      const pkg = body.packages[0]
      const release = pkg.releases.at(-1)!
      // Request-level range headers on JSON-RPC must never truncate internal checksum reads.
      const verify = await call('/mcp', reader, {
        method: 'POST',
        headers: { 'content-type': 'application/json', range: 'bytes=1-2', 'if-none-match': '*' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'verify_integrity',
            arguments: { format, name: pkg.name, version: release.version, verifyContent: true },
          },
        }),
      })
      const rpc = (await verify.json()) as {
        result: {
          structuredContent: {
            verified: boolean
            files: { name: string; downloadUrl: string; computedSha256: string }[]
          }
        }
      }
      const verified = rpc.result.structuredContent
      expect(verified?.verified, JSON.stringify(rpc)).toBe(true)
      expect(verified.files).toHaveLength(release.files.length)
      for (const file of verified.files) {
        expect(file.computedSha256).toBe(release.files.find((f) => f.name === file.name)?.sha256)
        const uri = new URL(file.downloadUrl)
        expect(uri.origin).toBe(host)
        const artifact = await call(uri.pathname, reader)
        expect(artifact.status, uri.pathname).toBe(200)
        expect(artifact.headers.get('x-checksum-sha256')).toBe(file.computedSha256)
      }
      const action = format === 'oci' ? 'tag' : 'yank'
      const edit = (key: string, patch: Record<string, unknown> = {}) =>
        call('/api/release', key, {
          method: 'PUT',
          body: JSON.stringify({
            format,
            name: pkg.name,
            version: release.version,
            action,
            tag: 'stable',
            previous: null,
            ...patch,
          }),
        })
      expect((await edit(reader)).status).toBe(403)
      expect((await edit(outsider)).status).toBe(403)
      expect((await edit(contributor)).status).toBe(200)
      if (format === 'oci') {
        expect((await edit(contributor, { tag: 'blob', version: pkg.releases[0].version })).status).toBe(400)
        expect((await edit(contributor, { tag: 'invalid/oci' })).status).toBe(400)
        expect((await edit(contributor, { action: 'yank' })).status).toBe(400)
        expect((await edit(contributor, { action: 'untag', previous: release.version })).status).toBe(200)
      } else {
        const list = (await (await call('/api/packages', reader)).json()) as { packages: PackageInfo[] }
        expect(list.packages[0].releases.at(-1)?.yanked).toBe(true)
        expect((await call(input.download, reader)).status).toBe(200)
        expect((await edit(contributor, { action: 'restore' })).status).toBe(200)
        if (format !== 'npm') expect((await edit(contributor, { action: 'tag' })).status).toBe(400)
      }
      const params = new URLSearchParams({
        format,
        name: pkg.name,
        version: release.version,
        file: release.files[0].name,
      })
      expect((await call('/api/file?' + params, reader)).status).toBe(200)
      expect((await call('/api/file?' + params, outsider)).status).toBe(403)
      expect((await call('/api/package?' + params, outsider)).status).toBe(403)
    },
  )
  it('never accepts owner or browser credentials at the MCP endpoint', async () => {
    const { call, issue } = client()
    const read = await issue('npm')
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    const init = {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      headers,
    }
    for (const key of [undefined, ownerKey]) {
      expect((await call('/mcp', key, init)).status).toBe(401)
    }
    expect(
      (await call('/mcp', read, { ...init, headers: { ...headers, origin: 'https://another.test' } })).status,
    ).toBe(403)
    expect((await call('/mcp', read, init)).ok).toBe(true)
  })
  it('strips write capabilities even when MCP is called with a publisher credential', async () => {
    const { issue, store } = client()
    const key = await issue('generic', '*', ['publish', 'read', 'manage'])
    const server = createServer(store)
    instances.push(server)
    const response = await server.fetch(
      new Request(host + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + key } }),
      {
        origin: host,
        ownerKey,
        adapters: {},
        mcp: async (_request, registryFor) => {
          const r = registryFor('generic')
          return Response.json(
            ['read', 'publish', 'manage'].map((action) =>
              r.can(action as 'read' | 'publish' | 'manage', 'fixture'),
            ),
          )
        },
      },
    )
    expect(await response.json()).toEqual([true, false, false])
  })
  it('pages only through permitted names and never discloses a private cursor', async () => {
    const { call, issue } = client()
    const read = await issue('generic', 'allowed/*')
    for (const n of ['secret', 'allowed/1', 'b', 'allowed/3', 'allowed/2']) {
      expect(
        (await call('/generic/' + encodeURIComponent(n) + '/v1/bin', ownerKey, { method: 'PUT', body: 'ok' }))
          .status,
      ).toBe(201)
    }
    let cursor = ''
    for (const n of [1, 2, 3]) {
      const page = (await (
        await call('/api/packages?limit=1&cursor=' + encodeURIComponent(cursor), read)
      ).json()) as { packages: PackageInfo[]; cursor?: string }
      expect(page.packages.map((p) => p.name)).toEqual(['allowed/' + n])
      expect(page.cursor).toBe(n === 3 ? undefined : 'generic/allowed/' + n)
      cursor = page.cursor ?? ''
    }
    expect((await call('/api/packages?limit=0', read)).status).toBe(400)
    expect((await call('/api/packages?cursor=generic/secret', read)).status).toBe(403)
  })
  it('preserves every npm publish and recomputes latest on conditional-write conflicts', async () => {
    const { call, issue } = client()
    const name = '@acme/module'
    const publisher = await issue('npm', '@acme/*', ['publish'])
    const reader = await issue('npm', '@acme/*')
    const path = '/npm/@acme%2fmodule'
    const versions = ['1.9.1', '1.0.0', '1.7.5', '1.12.0', '1.0.9', '1.4.4']
    const bodies = await Promise.all(
      versions.map(async (version) => JSON.stringify((await buildPublishBody({ name, version })).body)),
    )
    const published = await Promise.all(
      bodies.map((body) =>
        call(path, publisher, { method: 'PUT', body, headers: { 'content-type': 'application/json' } }),
      ),
    )
    expect(published.map((r) => r.status)).toEqual(versions.map(() => 201))
    expect((await call(path, publisher)).status).toBe(403)
    const res = await call(path, reader)
    const pkg = (await res.json()) as {
      versions: Record<string, unknown>
      'dist-tags': Record<string, string>
    }
    expect(Object.keys(pkg.versions).sort()).toEqual(versions.sort())
    expect(pkg['dist-tags']).toEqual({ latest: '1.12.0' })
    const tag = '/npm/-/package/@acme%2fmodule/dist-tags/stable'
    expect((await call(tag, publisher, { method: 'PUT', body: '"1.0.0"' })).status).toBe(403)
    const manager = await issue('npm', name, ['manage', 'read'])
    expect((await call(tag, manager, { method: 'PUT', body: '"1.0.0"' })).ok).toBe(true)
    expect(
      (await call(path, reader, { headers: { 'if-none-match': res.headers.get('etag')! } })).status,
    ).toBe(200)
    const tags = '/npm/-/package/@acme%2fmodule/dist-tags'
    const merge = await call(tags, manager, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stable: '1.4.4', beta: '9.0.0' }),
    })
    expect(merge.status).toBe(404)
    expect(await (await call(tags, reader)).json()).toEqual({ latest: '1.12.0', stable: '1.0.0' })
    const change = (version: string, key = manager) =>
      call('/api/release', key, {
        method: 'PUT',
        body: JSON.stringify({
          action: 'tag',
          format: 'npm',
          name,
          version,
          tag: 'stable',
          previous: '1.0.0',
        }),
      })
    expect((await change('1.7.5', await issue('npm', name, ['manage']))).status).toBe(403)
    const race = await Promise.all([change('1.7.5'), change('1.4.4')])
    expect(race.map((result) => result.status).sort()).toEqual([200, 409])
    expect((await change('1.9.1')).status).toBe(409)
  })
})
