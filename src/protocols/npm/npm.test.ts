import { registry } from '../../core/registry'
import { owner } from '../../core/access'
import { memoryStore } from '../../storage/memory'
import { gzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { testRegistry } from '../../../tests/harness.ts'
import type { Grant } from '../../contract.ts'
import { encodeUtf8, toBase64 } from './http.ts'
import { handle } from './index.ts'
import { INSTALL_V1_MEDIA_TYPE, prefersInstallV1 } from './packument.ts'
import { validateTarballAndIntegrity } from './tarball.ts'
import { buildPublishBody, createPackageTarball, createTarball } from './test-utils.ts'

const BASE = 'http://127.0.0.1:8787/npm'

function makeHarness(grants?: readonly Grant[], actor = 'owner') {
  const store = memoryStore()
  const call = async (
    rawPath: string,
    init?: RequestInit,
    override?: { grants?: readonly Grant[]; actor?: string },
  ) => {
    const id = override?.actor ?? actor
    const permissions = override?.grants ?? grants
    const identity = { id, owner: permissions === undefined, grants: [...(permissions ?? [])] }
    return testRegistry('npm', handle, identity, store)(rawPath, init)
  }
  const admin = registry({
    store,
    request: new Request(BASE),
    format: 'npm',
    identity: owner,
    origin: new URL(BASE).origin,
  })
  return { admin, call }
}

describe('npm protocol adapter', () => {
  describe('system endpoints', () => {
    it('supports root, /-/ping, and /-/whoami', async () => {
      const { call } = makeHarness(undefined, 'tok_ci_123')

      const root = await call('/')
      expect(root.status).toBe(200)
      expect(await root.json()).toEqual({ ok: true, registry: 'flarehouse' })

      const ping = await call('/-/ping')
      expect(ping.status).toBe(200)
      expect(await ping.json()).toEqual({})

      const whoami = await call('/-/whoami')
      expect(whoami.status).toBe(200)
      expect(await whoami.json()).toEqual({ username: 'tok_ci_123' })

      const headPing = await call('/-/ping', { method: 'HEAD' })
      expect(headPing.status).toBe(200)

      const postPing = await call('/-/ping', { method: 'POST' })
      expect(postPing.status).toBe(405)
      expect(postPing.headers.get('allow')).toContain('GET')
    })

    it('supports /-/v1/search with read-grant filtering and pagination', async () => {
      const { call } = makeHarness()

      for (const [name, desc] of [
        ['@acme/alpha', 'Alpha utilities for Flarehouse'],
        ['@acme/beta', 'Beta SDK'],
        ['@secret/gamma', 'Private internal tool'],
        ['unscoped-delta', 'Delta helper'],
      ] as const) {
        const { body } = await buildPublishBody({
          name,
          version: '1.0.0',
          manifestExtra: { description: desc, keywords: ['flarehouse'] },
        })
        const res = await call(`/${name.replace('/', '%2f')}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
        expect(res.status).toBe(201)
      }

      const acmeOnly: Grant[] = [{ format: 'npm', pattern: '@acme/*', actions: ['read'] }]
      const searchRes = await call('/-/v1/search?text=flarehouse&size=10&from=0', undefined, {
        grants: acmeOnly,
      })
      expect(searchRes.status).toBe(200)
      const data = (await searchRes.json()) as {
        objects: Array<{ package: { name: string; scope: string; version: string } }>
        total: number
      }
      expect(data.total).toBe(2)
      expect(data.objects.map((o) => o.package.name).sort()).toEqual(['@acme/alpha', '@acme/beta'])
      expect(data.objects[0]!.package.scope).toBe('acme')
    })
  })

  describe('scoped & unscoped publish, packument, single version & tarball', () => {
    it('publishes and serves scoped packages across encoded and unencoded paths', async () => {
      const { call } = makeHarness()
      const { body, tarball, shasum, integrity } = await buildPublishBody({
        name: '@acme/widget',
        version: '1.2.3',
        manifestExtra: {
          description: 'Acme widget',
          readme: '# Widget',
          readmeFilename: 'README.md',
          license: 'MIT',
          dependencies: { semver: '^7.0.0' },
          devDependencies: { vitest: '^5.0.0' },
          peerDependencies: { react: '>=18' },
          peerDependenciesMeta: { react: { optional: true } },
          bin: { widget: './bin/widget.js' },
          engines: { node: '>=20' },
          os: ['darwin', 'linux'],
          cpu: ['arm64', 'x64'],
          libc: ['glibc'],
          scripts: { postinstall: 'node setup.js' },
        },
      })

      const pub = await call('/@acme%2fwidget', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      expect(pub.status).toBe(201)
      expect(await pub.json()).toEqual({ ok: true, id: '@acme/widget', version: '1.2.3' })

      // Full packument via %2f, %2F, %40, and unencoded /@acme/widget
      for (const p of ['/@acme%2fwidget', '/@acme%2Fwidget', '/%40acme%2fwidget', '/@acme/widget']) {
        const res = await call(p, { headers: { accept: 'application/json' } })
        expect(res.status).toBe(200)
        expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8')
        expect(res.headers.get('vary')).toBe('Accept, Authorization')
        expect(res.headers.get('cache-control')).toBe('private, no-cache')
        expect(res.headers.get('etag')).toBeTruthy()

        const doc = (await res.json()) as Record<string, unknown>
        expect(doc._id).toBe('@acme/widget')
        expect(doc.name).toBe('@acme/widget')
        expect(doc.description).toBe('Acme widget')
        expect(doc.readme).toBe('# Widget')
        expect(doc['dist-tags']).toEqual({ latest: '1.2.3' })

        const time = doc.time as Record<string, string>
        expect(typeof time.created).toBe('string')
        expect(typeof time.modified).toBe('string')
        expect(typeof time['1.2.3']).toBe('string')

        const v = (doc.versions as Record<string, Record<string, unknown>>)['1.2.3']!
        expect(v._id).toBe('@acme/widget@1.2.3')
        expect(v.devDependencies).toEqual({ vitest: '^5.0.0' })
        // Server MUST rewrite dist.tarball to trusted registry.base, ignoring client-supplied evil URL
        expect(v.dist).toEqual({
          tarball: `${BASE}/@acme/widget/-/widget-1.2.3.tgz`,
          shasum,
          integrity,
          fileCount: 2,
          unpackedSize: expect.any(Number),
        })
      }

      // Abbreviated install-v1 packument (npm & Bun default Accept header)
      const corgiRes = await call('/@acme%2fwidget', {
        headers: {
          accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*',
        },
      })
      expect(corgiRes.status).toBe(200)
      expect(corgiRes.headers.get('content-type')).toBe(`${INSTALL_V1_MEDIA_TYPE}; charset=utf-8`)
      const corgi = (await corgiRes.json()) as Record<string, unknown>
      expect(corgi.name).toBe('@acme/widget')
      expect(typeof corgi.modified).toBe('string')
      expect(corgi.readme).toBeUndefined()
      expect(corgi.time).toBeUndefined()

      const cv = (corgi.versions as Record<string, Record<string, unknown>>)['1.2.3']!
      expect(cv.dependencies).toEqual({ semver: '^7.0.0' })
      expect(cv.peerDependencies).toEqual({ react: '>=18' })
      expect(cv.peerDependenciesMeta).toEqual({ react: { optional: true } })
      expect(cv.bin).toEqual({ widget: './bin/widget.js' })
      expect(cv.engines).toEqual({ node: '>=20' })
      expect(cv.os).toEqual(['darwin', 'linux'])
      expect(cv.cpu).toEqual(['arm64', 'x64'])
      expect(cv.libc).toEqual(['glibc'])
      expect(cv.hasInstallScript).toBe(true)
      expect(cv.devDependencies).toBeUndefined()
      expect(cv.readme).toBeUndefined()
      expect(cv.scripts).toBeUndefined()

      // ETag conditional GET -> 304 Not Modified, and full vs install-v1 have distinct ETags
      const fullRes = await call('/@acme%2fwidget', { headers: { accept: 'application/json' } })
      const corgiEtag = corgiRes.headers.get('etag')!
      const fullEtag = fullRes.headers.get('etag')!
      expect(corgiEtag).not.toBe(fullEtag)

      const notMod = await call('/@acme%2fwidget', {
        headers: {
          accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8',
          'if-none-match': corgiEtag,
        },
      })
      expect(notMod.status).toBe(304)
      expect(notMod.headers.get('etag')).toBe(corgiEtag)

      // Single version by exact semver and by dist-tag
      const singleVer = await call('/@acme/widget/1.2.3')
      expect(singleVer.status).toBe(200)
      expect(((await singleVer.json()) as Record<string, unknown>).version).toBe('1.2.3')

      const singleTag = await call('/@acme%2fwidget/latest')
      expect(singleTag.status).toBe(200)
      expect(((await singleTag.json()) as Record<string, unknown>).version).toBe('1.2.3')

      // Tarball download via unencoded and encoded scoped paths
      for (const tp of ['/@acme/widget/-/widget-1.2.3.tgz', '/@acme%2fwidget/-/widget-1.2.3.tgz']) {
        const dl = await call(tp)
        expect(dl.status).toBe(200)
        expect(dl.headers.get('content-type')).toBe('application/octet-stream')
        const dlBytes = new Uint8Array(await dl.arrayBuffer())
        expect(dlBytes).toEqual(tarball)
      }
    })

    it('supports unscoped packages with hyphenated names, prereleases, and build metadata', async () => {
      const { call } = makeHarness()
      const version = '2.0.0-beta.1+build.42'
      const { body, tarball } = await buildPublishBody({
        name: 'my-cool-pkg',
        version,
        distTags: { beta: version },
      })

      const pub = await call('/my-cool-pkg', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      expect(pub.status).toBe(201)

      const packument = (await (await call('/my-cool-pkg')).json()) as Record<string, unknown>
      expect(packument['dist-tags']).toEqual({ beta: version })
      const v = (packument.versions as Record<string, Record<string, unknown>>)[version]!
      expect((v.dist as Record<string, unknown>).tarball).toBe(
        `${BASE}/my-cool-pkg/-/my-cool-pkg-${version}.tgz`,
      )

      const dl = await call(`/my-cool-pkg/-/my-cool-pkg-${encodeURIComponent(version)}.tgz`)
      expect(dl.status).toBe(200)
      expect(new Uint8Array(await dl.arrayBuffer())).toEqual(tarball)
    })

    it('negotiates Accept header quality values accurately', () => {
      expect(prefersInstallV1(null)).toBe(false)
      expect(prefersInstallV1('*/*')).toBe(false)
      expect(prefersInstallV1('application/json')).toBe(false)
      expect(prefersInstallV1('application/vnd.npm.install-v1+json')).toBe(true)
      expect(
        prefersInstallV1('application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*'),
      ).toBe(true)
      expect(prefersInstallV1('application/json; q=1.0, application/vnd.npm.install-v1+json; q=0.5')).toBe(
        false,
      )
      expect(prefersInstallV1('application/vnd.npm.install-v1+json; q=0, application/json')).toBe(false)
      expect(prefersInstallV1('application/vnd.npm.install-v1+json;q=0.5, application/json;q=1.0')).toBe(
        false,
      )
    })
  })

  describe('immutability, dist-tags, and yanked releases', () => {
    it('enforces immutable versions and preserves existing tags on prerelease publish', async () => {
      const { call, admin } = makeHarness()

      const p1 = await buildPublishBody({ name: '@acme/core', version: '1.0.0' })
      expect(
        (
          await call('/@acme%2fcore', {
            method: 'PUT',
            body: JSON.stringify(p1.body),
          })
        ).status,
      ).toBe(201)

      // Idempotent retry with identical bytes succeeds (201)
      const retrySame = await call('/@acme%2fcore', {
        method: 'PUT',
        body: JSON.stringify(p1.body),
      })
      expect(retrySame.status).toBe(201)

      // Duplicate publish with different bytes MUST fail with 409 Conflict
      const p1Mutated = await buildPublishBody({
        name: '@acme/core',
        version: '1.0.0',
        tarball: createPackageTarball('@acme/core', '1.0.0', [
          { name: 'package/extra.js', content: 'export const mutated = true\n' },
        ]),
      })
      const dup = await call('/@acme%2fcore', {
        method: 'PUT',
        body: JSON.stringify(p1Mutated.body),
      })
      expect(dup.status).toBe(409)

      // Publish 2.0.0 advances latest to 2.0.0
      const p2Stable = await buildPublishBody({ name: '@acme/core', version: '2.0.0' })
      expect(
        (
          await call('/@acme%2fcore', {
            method: 'PUT',
            body: JSON.stringify(p2Stable.body),
          })
        ).status,
      ).toBe(201)

      // Publishing an older maintenance release 1.0.1 MUST NOT regress latest from 2.0.0
      const p1Patch = await buildPublishBody({ name: '@acme/core', version: '1.0.1' })
      expect(
        (
          await call('/@acme%2fcore', {
            method: 'PUT',
            body: JSON.stringify(p1Patch.body),
          })
        ).status,
      ).toBe(201)

      const tagsAfterPatch = await call('/-/package/@acme%2fcore/dist-tags')
      expect(await tagsAfterPatch.json()).toEqual({ latest: '2.0.0' })

      // Publish 2.1.0-rc.1 with tag next MUST preserve latest=2.0.0
      const p2 = await buildPublishBody({
        name: '@acme/core',
        version: '2.1.0-rc.1',
        distTags: { next: '2.1.0-rc.1' },
      })
      expect(
        (
          await call('/@acme%2fcore', {
            method: 'PUT',
            body: JSON.stringify(p2.body),
          })
        ).status,
      ).toBe(201)

      const tagsRes = await call('/-/package/@acme%2fcore/dist-tags')
      expect(tagsRes.status).toBe(200)
      expect(await tagsRes.json()).toEqual({ latest: '2.0.0', next: '2.1.0-rc.1' })

      // Move latest to 2.1.0-rc.1 via PUT dist-tag
      const setTag = await call('/-/package/@acme%2fcore/dist-tags/latest', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify('2.1.0-rc.1'),
      })
      expect(setTag.status).toBe(200)

      // Delete next tag via unencoded scoped dist-tag path
      const delTag = await call('/-/package/@acme/core/dist-tags/next', {
        method: 'DELETE',
      })
      expect(delTag.status).toBe(200)

      const tagsAfter = await call('/-/package/@acme/core/dist-tags')
      expect(await tagsAfter.json()).toEqual({ latest: '2.1.0-rc.1' })

      // Rejects unpublish / rev mutation / attachmentless PUT
      expect((await call('/@acme%2fcore/-rev/1-abc', { method: 'DELETE' })).status).toBe(405)
      expect((await call('/@acme%2fcore/-rev/1-abc', { method: 'PUT' })).status).toBe(405)
      expect(
        (
          await call('/@acme%2fcore', {
            method: 'PUT',
            body: JSON.stringify({
              name: '@acme/core',
              versions: { '1.0.0': { name: '@acme/core', version: '1.0.0', deprecated: 'no' } },
            }),
          })
        ).status,
      ).toBe(405)

      // Yanked release surfaces as deprecated in both full and install-v1 packuments
      await admin.yank('@acme/core', '1.0.0', true)
      const corgi = (await (
        await call('/@acme%2fcore', { headers: { accept: INSTALL_V1_MEDIA_TYPE } })
      ).json()) as { versions: Record<string, { deprecated?: string }> }
      expect(corgi.versions['1.0.0']!.deprecated).toBe('This version has been yanked.')
      expect(corgi.versions['2.1.0-rc.1']!.deprecated).toBeUndefined()
    })

    it('rejects invalid dist-tag names including semver ranges and reserved names', async () => {
      const { call } = makeHarness()
      const p1 = await buildPublishBody({ name: 'tag-test', version: '1.0.0' })
      expect((await call('/tag-test', { method: 'PUT', body: JSON.stringify(p1.body) })).status).toBe(201)

      for (const badTag of ['1.0.0', 'v1', '^1.0.0', '*', '__proto__', 'constructor', 'prototype']) {
        const res = await call(`/-/package/tag-test/dist-tags/${encodeURIComponent(badTag)}`, {
          method: 'PUT',
          body: JSON.stringify('1.0.0'),
        })
        expect(res.status).toBe(400)
      }

      // Rejects dist-tag referencing a different version during publish
      const p2 = await buildPublishBody({
        name: 'tag-test',
        version: '1.0.1',
        distTags: { latest: '1.0.0' },
      })
      const badPub = await call('/tag-test', { method: 'PUT', body: JSON.stringify(p2.body) })
      expect(badPub.status).toBe(400)
    })
  })

  describe('tarball, integrity, path, and prototype-pollution security', () => {
    it('rejects corrupt tarballs, ZipSlip traversal, symlink escapes, and package.json mismatch', async () => {
      // Non-gzip
      await expect(
        validateTarballAndIntegrity(encodeUtf8('not a gzip archive at all'), 'foo', '1.0.0'),
      ).rejects.toThrow(/gzip/i)

      // Bad tar checksum
      const badChecksum = createTarball([
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: 'foo', version: '1.0.0' }),
          corruptChecksum: true,
        },
      ])
      await expect(validateTarballAndIntegrity(badChecksum, 'foo', '1.0.0')).rejects.toThrow(/checksum/i)

      // Truncated tar (missing end of file)
      const truncated = gzipSync(
        createTarball([{ name: 'package/package.json', content: '{}' }]).subarray(0, 12),
      )
      const truncBuf = new Uint8Array(new ArrayBuffer(truncated.byteLength))
      truncBuf.set(truncated)
      await expect(validateTarballAndIntegrity(truncBuf, 'foo', '1.0.0')).rejects.toThrow()

      // Missing package.json
      const noPkgJson = createTarball([{ name: 'package/index.js', content: 'export default 1' }])
      await expect(validateTarballAndIntegrity(noPkgJson, 'foo', '1.0.0')).rejects.toThrow(/package\.json/i)

      // Mismatched name/version inside package.json
      const wrongPkg = createPackageTarball('evil-pkg', '1.0.0')
      await expect(validateTarballAndIntegrity(wrongPkg, 'foo', '1.0.0')).rejects.toThrow(/does not match/i)

      // ZipSlip path traversal
      const zipSlip = createTarball([
        { name: 'package/package.json', content: JSON.stringify({ name: 'foo', version: '1.0.0' }) },
        { name: 'package/../../etc/passwd', content: 'root:x:0:0' },
      ])
      await expect(validateTarballAndIntegrity(zipSlip, 'foo', '1.0.0')).rejects.toThrow(/traversal/i)

      // Absolute path entry
      const absPath = createTarball([
        { name: 'package/package.json', content: JSON.stringify({ name: 'foo', version: '1.0.0' }) },
        { name: '/etc/passwd', content: 'nope' },
      ])
      await expect(validateTarballAndIntegrity(absPath, 'foo', '1.0.0')).rejects.toThrow(/absolute/i)

      // Symlink escaping package root
      const symlinkEscape = createTarball([
        { name: 'package/package.json', content: JSON.stringify({ name: 'foo', version: '1.0.0' }) },
        { name: 'package/link', typeFlag: '2', linkName: '../../etc/passwd' },
      ])
      await expect(validateTarballAndIntegrity(symlinkEscape, 'foo', '1.0.0')).rejects.toThrow(
        /escapes package root/i,
      )

      // Device file rejected
      const devFile = createTarball([
        { name: 'package/package.json', content: JSON.stringify({ name: 'foo', version: '1.0.0' }) },
        { name: 'package/devnull', typeFlag: '3' },
      ])
      await expect(validateTarballAndIntegrity(devFile, 'foo', '1.0.0')).rejects.toThrow(/special file/i)

      // Prototype pollution inside tarball package.json rejected
      const protoTar = createTarball([
        {
          name: 'package/package.json',
          content: '{"name":"foo","version":"1.0.0","__proto__":{"polluted":true}}',
        },
      ])
      await expect(validateTarballAndIntegrity(protoTar, 'foo', '1.0.0')).rejects.toThrow(
        /Forbidden property/i,
      )
    })

    it('stops gzip decompression bombs before OOM and supports PAX/GNU long names & binding.gyp', async () => {
      // Decompression bomb: highly compressible zero-filled entry exceeding custom 128 KiB test cap
      const hugeZeros = new Uint8Array(512 * 1024)
      const bomb = createTarball([
        { name: 'package/package.json', content: JSON.stringify({ name: 'bomb', version: '1.0.0' }) },
        { name: 'package/zeros.bin', content: hugeZeros },
      ])
      expect(bomb.byteLength).toBeLessThan(10_000)
      await expect(
        validateTarballAndIntegrity(bomb, 'bomb', '1.0.0', undefined, {
          maxUnpackedBytes: 128 * 1024,
        }),
      ).rejects.toThrow(/exceeds maximum/i)

      // PAX UTF-8 extended path + binding.gyp detection
      const paxPath = `package/${'a'.repeat(110)}-café.txt`
      const paxRecordBody = `path=${paxPath}\n`
      const provisionalLen = encodeUtf8(paxRecordBody).byteLength + 4
      const fullLen = encodeUtf8(`${provisionalLen} ${paxRecordBody}`).byteLength
      const paxPayload = encodeUtf8(`${fullLen} ${paxRecordBody}`)
      const validPax = createTarball([
        { name: 'package/package.json', content: JSON.stringify({ name: 'native-pkg', version: '1.0.0' }) },
        { name: 'package/binding.gyp', content: '{"targets":[]}' },
        { name: 'PaxHeader/file', typeFlag: 'x', content: paxPayload },
        { name: 'package/truncated', content: 'hello utf8 pax' },
      ])
      const result = await validateTarballAndIntegrity(validPax, 'native-pkg', '1.0.0')
      expect(result.hasBindingGyp).toBe(true)
      expect(result.fileCount).toBe(3)
    })

    it('rejects mismatched shasum, integrity, attachment length, and reserved JSON keys on PUT', async () => {
      const { call } = makeHarness()

      // Shasum mismatch
      const p1 = await buildPublishBody({ name: 'sec-pkg', version: '1.0.0' })
      const v1 = (p1.body.versions as Record<string, Record<string, unknown>>)['1.0.0']!
      ;(v1.dist as Record<string, unknown>).shasum = '0'.repeat(40)
      expect((await call('/sec-pkg', { method: 'PUT', body: JSON.stringify(p1.body) })).status).toBe(400)

      // Integrity mismatch
      const p2 = await buildPublishBody({ name: 'sec-pkg', version: '1.0.0' })
      const v2 = (p2.body.versions as Record<string, Record<string, unknown>>)['1.0.0']!
      ;(v2.dist as Record<string, unknown>).integrity = `sha512-${toBase64(new Uint8Array(64))}`
      expect((await call('/sec-pkg', { method: 'PUT', body: JSON.stringify(p2.body) })).status).toBe(400)

      // Attachment length mismatch
      const p3 = await buildPublishBody({ name: 'sec-pkg', version: '1.0.0' })
      const att = (p3.body._attachments as Record<string, Record<string, unknown>>)['sec-pkg-1.0.0.tgz']!
      att.length = 999999
      expect((await call('/sec-pkg', { method: 'PUT', body: JSON.stringify(p3.body) })).status).toBe(400)

      // Prototype pollution in publish body
      const rawProto = '{"name":"sec-pkg","__proto__":{"admin":true},"versions":{}}'
      expect((await call('/sec-pkg', { method: 'PUT', body: rawProto })).status).toBe(400)

      // Malformed / traversal / reserved URLs
      for (const badPath of [
        '/__proto__',
        '/@__proto__/pkg',
        '/@acme/constructor',
        '/@acme%252fpkg',
        '/@acme%2fpkg%ZZ',
        '/UPPERCASE',
        '/node_modules',
        '/@acme/pkg/-/other-1.0.0.tgz',
        '/@acme/pkg/-/pkg-v1.0.0.tgz',
        '//double',
        '/trailing/',
      ]) {
        const res = await call(badPath)
        expect(res.status, `expected 400 for ${badPath}`).toBe(400)
      }

      // Invalid base64 attachment rejected
      const p4 = await buildPublishBody({ name: 'sec-pkg', version: '1.0.0' })
      const att4 = (p4.body._attachments as Record<string, Record<string, unknown>>)['sec-pkg-1.0.0.tgz']!
      att4.data = '!!!not-valid-base64!!!'
      delete att4.length
      expect((await call('/sec-pkg', { method: 'PUT', body: JSON.stringify(p4.body) })).status).toBe(400)

      // Reject excessive declared lengths even if the body is short
      const oversized = await call('/sec-pkg', {
        method: 'PUT',
        headers: { 'content-length': String(100_000_001) },
        body: '{}',
      })
      expect(oversized.status).toBe(413)
    })

    it('supports GNU LongName tar entries, SHA-256 SRI verification, and bulk POST dist-tags', async () => {
      const { call } = makeHarness()
      const longRelPath = `package/${'nested-dir/'.repeat(12)}file.txt`
      const tarball = createTarball([
        {
          name: 'package/package.json',
          content: JSON.stringify({ name: '@acme/longpath', version: '1.0.0' }),
        },
        { name: '././@LongLink', typeFlag: 'L', content: `${longRelPath}\0` },
        { name: 'package/truncated-name', content: 'long file body' },
      ])

      const sha256 = new Uint8Array(await crypto.subtle.digest('SHA-256', tarball))
      const { body, integrity } = await buildPublishBody({
        name: '@acme/longpath',
        version: '1.0.0',
        tarball,
      })
      const v = (body.versions as Record<string, Record<string, unknown>>)['1.0.0']!
      ;(v.dist as Record<string, unknown>).integrity = `${integrity} sha256-${toBase64(sha256)}`

      const pub = await call('/@acme%2flongpath', {
        method: 'PUT',
        body: JSON.stringify(body),
      })
      expect(pub.status).toBe(201)

      const bulk = await call('/-/package/@acme%2flongpath/dist-tags', {
        method: 'POST',
        body: JSON.stringify({ stable: '1.0.0', lts: '1.0.0' }),
      })
      expect(bulk.status).toBe(200)

      const tags = await call('/-/package/@acme%2flongpath/dist-tags')
      expect(await tags.json()).toEqual({ latest: '1.0.0', stable: '1.0.0', lts: '1.0.0' })

      const headPack = await call('/@acme%2flongpath', { method: 'HEAD' })
      expect(headPack.status).toBe(200)
      expect(headPack.headers.get('etag')).toBeTruthy()
      expect(await headPack.text()).toBe('')
    })
  })

  describe('independent granular grants enforcement', () => {
    it('enforces read, publish, and manage independently and checks publish before reading body', async () => {
      const { call } = makeHarness()
      const publishOnly: Grant[] = [{ format: 'npm', pattern: '@acme/*', actions: ['publish'] }]
      const readOnly: Grant[] = [{ format: 'npm', pattern: '@acme/*', actions: ['read'] }]
      const manageOnly: Grant[] = [{ format: 'npm', pattern: '@acme/*', actions: ['manage'] }]

      const { body } = await buildPublishBody({ name: '@acme/private', version: '1.0.0' })

      // Read-only token cannot publish (rejected with 403 even with invalid body!)
      const deniedPub = await call(
        '/@acme%2fprivate',
        { method: 'PUT', body: 'not-even-valid-json' },
        { grants: readOnly },
      )
      expect(deniedPub.status).toBe(403)

      // Publish-only token CAN publish without having read permission
      const allowedPub = await call(
        '/@acme%2fprivate',
        { method: 'PUT', body: JSON.stringify(body) },
        { grants: publishOnly },
      )
      expect(allowedPub.status).toBe(201)

      // Publish-only token CANNOT read packument or tarball or move dist-tags
      expect((await call('/@acme%2fprivate', undefined, { grants: publishOnly })).status).toBe(403)
      expect(
        (await call('/@acme/private/-/private-1.0.0.tgz', undefined, { grants: publishOnly })).status,
      ).toBe(403)
      expect(
        (
          await call(
            '/-/package/@acme%2fprivate/dist-tags/canary',
            { method: 'PUT', body: JSON.stringify('1.0.0') },
            { grants: publishOnly },
          )
        ).status,
      ).toBe(403)

      // Manage-only token CAN move/delete dist-tags without read or publish
      expect(
        (
          await call(
            '/-/package/@acme%2fprivate/dist-tags/canary',
            { method: 'PUT', body: JSON.stringify('1.0.0') },
            { grants: manageOnly },
          )
        ).status,
      ).toBe(200)
      expect((await call('/@acme%2fprivate', undefined, { grants: manageOnly })).status).toBe(403)

      // Read-only token CAN read @acme/private and download tarball, CANNOT read @other/private
      expect((await call('/@acme%2fprivate', undefined, { grants: readOnly })).status).toBe(200)
      expect((await call('/@acme/private/-/private-1.0.0.tgz', undefined, { grants: readOnly })).status).toBe(
        200,
      )
      expect((await call('/@other%2fprivate', undefined, { grants: readOnly })).status).toBe(403)
    })
  })

  describe('core registry integration', () => {
    it('works end-to-end with tests/harness.ts (idempotent retry, 409 on mutated bytes, non-regressing latest)', async () => {
      const request = testRegistry('npm', handle)

      const v2 = await buildPublishBody({ name: '@acme/harness', version: '2.0.0' })
      expect(
        (await request('/@acme%2fharness', { method: 'PUT', body: JSON.stringify(v2.body) })).status,
      ).toBe(201)

      // Idempotent retry with identical bytes -> 201
      expect(
        (await request('/@acme%2fharness', { method: 'PUT', body: JSON.stringify(v2.body) })).status,
      ).toBe(201)

      // Mutated bytes for same version -> 409
      const v2Mutated = await buildPublishBody({
        name: '@acme/harness',
        version: '2.0.0',
        tarball: createPackageTarball('@acme/harness', '2.0.0', [
          { name: 'package/changed.js', content: 'export const changed = 1\n' },
        ]),
      })
      expect(
        (await request('/@acme%2fharness', { method: 'PUT', body: JSON.stringify(v2Mutated.body) })).status,
      ).toBe(409)

      // Older maintenance release 1.0.1 does not regress latest from 2.0.0
      const v1 = await buildPublishBody({ name: '@acme/harness', version: '1.0.1' })
      expect(
        (await request('/@acme%2fharness', { method: 'PUT', body: JSON.stringify(v1.body) })).status,
      ).toBe(201)

      const tagsRes = await request('/-/package/@acme%2fharness/dist-tags')
      expect(tagsRes.status).toBe(200)
      expect(await tagsRes.json()).toEqual({ latest: '2.0.0' })

      const dl = await request('/@acme/harness/-/harness-2.0.0.tgz')
      expect(dl.status).toBe(200)
      expect(new Uint8Array(await dl.arrayBuffer())).toEqual(v2.tarball)
    })

    it('detects npm-shrinkwrap.json, deduplicates version readmes in full packument, and invalidates packument cache on mutations', async () => {
      const request = testRegistry('npm', handle)
      const tarball = createPackageTarball('@acme/cache-test', '1.0.0', [
        { name: 'package/npm-shrinkwrap.json', content: '{"lockfileVersion":3}' },
      ])
      const v1 = await buildPublishBody({
        name: '@acme/cache-test',
        version: '1.0.0',
        tarball,
        manifestExtra: { readme: '# Full Readme', readmeFilename: 'README.md' },
      })
      expect(
        (await request('/@acme%2fcache-test', { method: 'PUT', body: JSON.stringify(v1.body) })).status,
      ).toBe(201)

      const corgi1 = await request('/@acme%2fcache-test', {
        headers: { accept: INSTALL_V1_MEDIA_TYPE },
      })
      expect(corgi1.status).toBe(200)
      const corgiDoc1 = (await corgi1.json()) as {
        'dist-tags': Record<string, string>
        versions: Record<string, { _hasShrinkwrap?: boolean }>
      }
      expect(corgiDoc1.versions['1.0.0']!._hasShrinkwrap).toBe(true)
      const etag1 = corgi1.headers.get('etag')!

      // Warm cache hit + 304 Not Modified
      const notMod = await request('/@acme%2fcache-test', {
        headers: { accept: INSTALL_V1_MEDIA_TYPE, 'if-none-match': etag1 },
      })
      expect(notMod.status).toBe(304)

      // Full packument lifts readme to top level without duplicating inside versions[v]
      const fullRes = await request('/@acme%2fcache-test', { headers: { accept: 'application/json' } })
      const fullDoc = (await fullRes.json()) as {
        readme: string
        versions: Record<string, { readme?: string }>
      }
      expect(fullDoc.readme).toBe('# Full Readme')
      expect(fullDoc.versions['1.0.0']!.readme).toBeUndefined()

      // Single-version endpoint retains readme and supports ETag 304
      const singleRes = await request('/@acme%2fcache-test/1.0.0')
      expect(singleRes.status).toBe(200)
      const singleEtag = singleRes.headers.get('etag')!
      expect(((await singleRes.json()) as { readme?: string }).readme).toBe('# Full Readme')
      expect(
        (await request('/@acme%2fcache-test/1.0.0', { headers: { 'if-none-match': singleEtag } })).status,
      ).toBe(304)

      // Moving a dist-tag immediately invalidates packument cache and changes ETag
      expect(
        (
          await request('/-/package/@acme%2fcache-test/dist-tags/stable', {
            method: 'PUT',
            body: JSON.stringify('1.0.0'),
          })
        ).status,
      ).toBe(200)

      const corgi2 = await request('/@acme%2fcache-test', {
        headers: { accept: INSTALL_V1_MEDIA_TYPE, 'if-none-match': etag1 },
      })
      expect(corgi2.status).toBe(200)
      expect(corgi2.headers.get('etag')).not.toBe(etag1)
      const corgiDoc2 = (await corgi2.json()) as { 'dist-tags': Record<string, string> }
      expect(corgiDoc2['dist-tags']).toEqual({ latest: '1.0.0', stable: '1.0.0' })
    })
  })
})
