// Two isolated registries prove client-side credential routing before a mixed HTTPS benchmark.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomSecret } from '../src/core/access'
import { buildPublishBody } from '../src/protocols/npm/test-utils'
import { prepare, type Input } from './bench/npm-clients'

const token = randomSecret()
const temp = await mkdtemp(join(tmpdir(), 'flarehouse-routing-'))
async function registry(name: string, authenticated: boolean) {
  const version = '1.0.0'
  const path = name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz'
  const { tarball, integrity } = await buildPublishBody({ name, version })
  const input: Input = {
    name,
    version,
    path,
    bytes: Buffer.from(tarball),
    integrity,
    manifest: { name, version },
  }
  let wrong = 0
  let downloads = 0
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    development: false,
    fetch(request, listener) {
      const origin = 'http://127.0.0.1:' + listener.port
      const url = new URL(request.url)
      const base = origin + '/npm/'
      const auth = request.headers.get('authorization')
      if (
        auth !== (authenticated ? 'Bearer ' + token : null) ||
        request.method !== 'GET' ||
        url.origin !== origin ||
        url.search
      ) {
        wrong++
        return new Response(null, { status: 403 })
      }
      if (url.pathname === '/npm/' + path) {
        downloads++
        return new Response(tarball, {
          headers: { 'cache-control': 'private, no-store', 'content-type': 'application/octet-stream' },
        })
      }
      if (decodeURIComponent(url.pathname) !== '/npm/' + name) return new Response(null, { status: 404 })
      const manifest = { name, version, dist: { tarball: base + path, integrity } }
      return Response.json({ name, versions: { [version]: manifest }, 'dist-tags': { latest: version } })
    },
  })
  return {
    input,
    base: server.url.origin + '/npm/',
    stop: () => server.stop(true),
    verify(expected: number) {
      assert.equal(wrong, 0, 'Unexpected origin or credentials')
      assert.equal(downloads, expected, 'Unexpected package source or stale package cache')
    },
  }
}
const primary = await registry('one', true)
const secondary = await registry('@second/two', false)
try {
  const site = {
    key: 'two-sources',
    base: primary.base,
    token,
    publicScope: { prefix: '@second', base: secondary.base },
  }
  let expected = 0
  for (const client of ['bun', 'npm'] as const) {
    const runner = await prepare(client, site, [primary.input, secondary.input], temp, () => {})
    await runner.cold(false)
    await runner.cold(true)
    expected += 3
    primary.verify(expected)
    secondary.verify(expected)
  }
  console.log('Bun and npm verified separate origins and credentials for resolved and frozen installs.')
} finally {
  await primary.stop()
  await secondary.stop()
  await rm(temp, { recursive: true, force: true })
}
