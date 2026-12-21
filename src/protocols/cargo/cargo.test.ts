import { gzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { testRegistry } from '../../../tests/harness'
import type { Grant } from '../../contract'
import { owner, type Identity } from '../../core/access'
import { hex } from '../../core/http'
import { memoryStore } from '../../storage/memory'
import { handle } from './index'

const encoder = new TextEncoder()

function scopedIdentity(id: string, grants: Grant[]): Identity {
  return { id, owner: false, grants }
}

interface TarInput {
  name: string
  content?: string | Uint8Array
  typeflag?: string
  linkname?: string
}

function buildTar(entries: TarInput[]): Uint8Array {
  const blocks: Uint8Array[] = []
  for (const entry of entries) {
    const data =
      entry.content === undefined
        ? new Uint8Array(0)
        : typeof entry.content === 'string'
          ? encoder.encode(entry.content)
          : entry.content
    const header = new Uint8Array(512)
    header.set(encoder.encode(entry.name).subarray(0, 100), 0)
    header.set(encoder.encode('0000644\0'), 100)
    header.set(encoder.encode('0000000\0'), 108)
    header.set(encoder.encode('0000000\0'), 116)
    header.set(encoder.encode(`${data.byteLength.toString(8).padStart(11, '0')}\0`), 124)
    header.set(encoder.encode('00000000000\0'), 136)
    header.fill(0x20, 148, 156)
    header[156] = (entry.typeflag ?? '0').charCodeAt(0)
    if (entry.linkname) {
      header.set(encoder.encode(entry.linkname).subarray(0, 100), 157)
    }
    header.set(encoder.encode('ustar\0'), 257)
    header.set(encoder.encode('00'), 263)

    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]
    header.set(encoder.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148)
    blocks.push(header)

    if (data.byteLength > 0) {
      blocks.push(data)
      const pad = (512 - (data.byteLength % 512)) % 512
      if (pad > 0) blocks.push(new Uint8Array(pad))
    }
  }
  blocks.push(new Uint8Array(1024))
  const total = blocks.reduce((acc, b) => acc + b.byteLength, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const b of blocks) {
    out.set(b, off)
    off += b.byteLength
  }
  return out
}

function makeCrateArchive(name: string, version: string, libBody = 'pub fn ok() {}'): Uint8Array {
  const prefix = `${name.toLowerCase()}-${version}`
  return gzipSync(
    buildTar([
      { name: `${prefix}/Cargo.toml`, content: `[package]\nname = "${name}"\nversion = "${version}"\n` },
      { name: `${prefix}/src/lib.rs`, content: libBody },
    ]),
  )
}

function buildPublishBody(meta: Record<string, unknown>, crateBytes?: Uint8Array): Uint8Array<ArrayBuffer> {
  const jsonBytes = encoder.encode(JSON.stringify(meta))
  const archive = crateBytes ?? makeCrateArchive(String(meta.name ?? 'demo'), String(meta.vers ?? '0.1.0'))
  const out = new Uint8Array(4 + jsonBytes.byteLength + 4 + archive.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, jsonBytes.byteLength, true)
  out.set(jsonBytes, 4)
  view.setUint32(4 + jsonBytes.byteLength, archive.byteLength, true)
  out.set(archive, 8 + jsonBytes.byteLength)
  return out
}

describe('Cargo protocol adapter', () => {
  it('serves sparse index config.json with ETag/304 at /config.json and /index/config.json', async () => {
    const call = testRegistry('cargo', handle)
    for (const path of ['/config.json', '/index/config.json']) {
      const res = await call(path)
      expect(res.status).toBe(200)
      const etag = res.headers.get('etag')
      expect(etag).toBeTruthy()
      expect(await res.json()).toEqual({
        dl: 'http://127.0.0.1:8787/cargo/api/v1/crates/{crate}/{version}/download',
        api: 'http://127.0.0.1:8787/cargo',
        'auth-required': true,
      })
      const cached = await call(path, { headers: { 'if-none-match': etag! } })
      expect(cached.status).toBe(304)
    }
  })

  it('publishes, serves sparse index, downloads, yanks, unyanks, and searches crates', async () => {
    const store = memoryStore()
    const call = testRegistry('cargo', handle, owner, store)
    const archive1 = makeCrateArchive('my-crate', '0.1.0', 'pub fn v1() {}')
    const archive1Tampered = makeCrateArchive('my-crate', '0.1.0', 'pub fn tampered() {}')
    const expectedSha1 = await hex('SHA-256', archive1)

    const pub1 = await call('/api/v1/crates/new', {
      method: 'PUT',
      body: buildPublishBody(
        {
          name: 'my-crate',
          vers: '0.1.0',
          description: 'Private utility crate',
          rust_version: '1.80',
          features: { default: ['std'], std: ['dep:serde'] },
          deps: [
            {
              name: 'serde_real',
              explicit_name_in_toml: 'serde',
              version_req: '^1.0',
              features: ['derive'],
              optional: true,
              default_features: false,
              target: null,
              kind: 'normal',
              registry: null,
            },
          ],
        },
        archive1,
      ),
    })
    expect(pub1.status).toBe(200)
    expect(await pub1.json()).toEqual({
      warnings: { invalid_categories: [], invalid_badges: [], other: [] },
    })

    // Immutable: republishing same version with different bytes fails with 409 and Cargo error format
    const dup = await call('/api/v1/crates/new', {
      method: 'PUT',
      body: buildPublishBody({ name: 'my-crate', vers: '0.1.0' }, archive1Tampered),
    })
    expect(dup.status).toBe(409)
    expect(await dup.json()).toEqual({ errors: [{ detail: 'Files are immutable' }] })

    // Sparse index entry
    const idx1 = await call('/my/-c/my-crate')
    expect(idx1.status).toBe(200)
    const etag1 = idx1.headers.get('etag')
    expect(etag1).toBeTruthy()
    const lines1 = (await idx1.text()).trim().split('\n')
    expect(lines1).toHaveLength(1)
    expect(JSON.parse(lines1[0])).toEqual({
      name: 'my-crate',
      vers: '0.1.0',
      deps: [
        {
          name: 'serde',
          package: 'serde_real',
          req: '^1.0',
          features: ['derive'],
          optional: true,
          default_features: false,
          target: null,
          kind: 'normal',
        },
      ],
      cksum: expectedSha1,
      features: { default: ['std'], std: ['dep:serde'] },
      yanked: false,
      links: null,
      v: 2,
      rust_version: '1.80',
    })

    // Conditional cached read returns 304 when authorized, 403 when unauthorized
    expect((await call('/my/-c/my-crate', { headers: { 'if-none-match': etag1! } })).status).toBe(304)
    const otherReader = testRegistry(
      'cargo',
      handle,
      scopedIdentity('other', [{ format: 'cargo', pattern: 'other-crate', actions: ['read'] }]),
      store,
    )
    expect((await otherReader('/my/-c/my-crate', { headers: { 'if-none-match': etag1! } })).status).toBe(403)

    // Download crate bytes & HEAD
    const dl = await call('/api/v1/crates/my-crate/0.1.0/download')
    expect(dl.status).toBe(200)
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(archive1)
    const headDl = await call('/api/v1/crates/my-crate/0.1.0/download', { method: 'HEAD' })
    expect(headDl.status).toBe(200)
    expect(await headDl.text()).toBe('')

    // Yank and verify index reflects yanked: true with new ETag
    const yankRes = await call('/api/v1/crates/my-crate/0.1.0/yank', { method: 'DELETE' })
    expect(yankRes.status).toBe(200)
    expect(await yankRes.json()).toEqual({ ok: true })

    const idxAfterYank = await call('/my/-c/my-crate', { headers: { 'if-none-match': etag1! } })
    expect(idxAfterYank.status).toBe(200)
    expect(idxAfterYank.headers.get('etag')).not.toBe(etag1)
    expect(JSON.parse((await idxAfterYank.text()).trim()).yanked).toBe(true)

    // Unyank and verify yanked: false
    const unyankRes = await call('/api/v1/crates/my-crate/0.1.0/unyank', { method: 'PUT' })
    expect(unyankRes.status).toBe(200)
    expect(await unyankRes.json()).toEqual({ ok: true })
    expect(JSON.parse((await (await call('/my/-c/my-crate')).text()).trim()).yanked).toBe(false)

    // Search supports hyphen/underscore equivalence
    const search = await call('/api/v1/crates?q=my_crate&per_page=5')
    expect(search.status).toBe(200)
    expect(await search.json()).toEqual({
      crates: [{ name: 'my-crate', max_version: '0.1.0', description: 'Private utility crate' }],
      meta: { total: 1 },
    })
  })

  it('supports 1, 2, 3, and 4+ character sparse index paths and rejects wrong prefixes', async () => {
    const call = testRegistry('cargo', handle)
    const cases: Array<[string, string, string]> = [
      ['a', '/1/a', '/2/a'],
      ['ab', '/2/ab', '/1/ab'],
      ['abc', '/3/a/abc', '/3/b/abc'],
      ['abcd', '/ab/cd/abcd', '/ab/xx/abcd'],
    ]

    for (const [name, validPath, invalidPath] of cases) {
      const pub = await call('/api/v1/crates/new', {
        method: 'PUT',
        body: buildPublishBody({ name, vers: '0.1.0' }),
      })
      expect(pub.status).toBe(200)

      const ok = await call(validPath)
      expect(ok.status).toBe(200)
      expect(JSON.parse((await ok.text()).trim()).name).toBe(name)
      expect((await call(`/index${validPath}`)).status).toBe(200)
      expect((await call(invalidPath)).status).toBe(404)
    }
  })

  it('enforces independent read, publish, and manage grants before archive unpacking', async () => {
    const store = memoryStore()
    const pubClient = testRegistry(
      'cargo',
      handle,
      scopedIdentity('pub', [{ format: 'cargo', pattern: 'scoped-crate', actions: ['publish'] }]),
      store,
    )
    const readClient = testRegistry(
      'cargo',
      handle,
      scopedIdentity('read', [{ format: 'cargo', pattern: 'scoped-crate', actions: ['read'] }]),
      store,
    )
    const manageClient = testRegistry(
      'cargo',
      handle,
      scopedIdentity('manage', [{ format: 'cargo', pattern: 'scoped-crate', actions: ['manage'] }]),
      store,
    )

    // Unauthorized token gets 403 even on corrupt archive bytes (permission check runs first)
    const deniedBeforeUnpack = await readClient('/api/v1/crates/new', {
      method: 'PUT',
      body: buildPublishBody({ name: 'scoped-crate', vers: '1.0.0' }, new Uint8Array([1, 2, 3, 4])),
    })
    expect(deniedBeforeUnpack.status).toBe(403)

    const pub = await pubClient('/api/v1/crates/new', {
      method: 'PUT',
      body: buildPublishBody({ name: 'scoped-crate', vers: '1.0.0' }),
    })
    expect(pub.status).toBe(200)
    expect((await pubClient('/sc/op/scoped-crate')).status).toBe(403)
    expect((await pubClient('/api/v1/crates/scoped-crate/1.0.0/download')).status).toBe(403)
    expect((await pubClient('/api/v1/crates/scoped-crate/1.0.0/yank', { method: 'DELETE' })).status).toBe(403)

    expect((await readClient('/sc/op/scoped-crate')).status).toBe(200)
    expect((await readClient('/api/v1/crates/scoped-crate/1.0.0/download')).status).toBe(200)
    expect((await readClient('/api/v1/crates/scoped-crate/1.0.0/yank', { method: 'DELETE' })).status).toBe(
      403,
    )

    expect((await manageClient('/api/v1/crates/scoped-crate/1.0.0/yank', { method: 'DELETE' })).status).toBe(
      200,
    )
    expect((await manageClient('/sc/op/scoped-crate')).status).toBe(403)
  })

  it('rejects malformed payloads, path traversal, escaping symlinks, missing Cargo.toml, and reserved names', async () => {
    const call = testRegistry('cargo', handle)

    expect(
      (await call('/api/v1/crates/new', { method: 'PUT', body: new Uint8Array([1, 2, 3]) })).status,
    ).toBe(400)

    expect(
      (
        await call('/api/v1/crates/new', {
          method: 'PUT',
          body: buildPublishBody({ name: 'bad-gzip', vers: '0.1.0' }, new Uint8Array([1, 2, 3, 4])),
        })
      ).status,
    ).toBe(400)

    // Gzip containing non-tar bytes
    expect(
      (
        await call('/api/v1/crates/new', {
          method: 'PUT',
          body: buildPublishBody(
            { name: 'not-tar', vers: '0.1.0' },
            gzipSync(encoder.encode('not-a-tarball')),
          ),
        })
      ).status,
    ).toBe(400)

    // Tarball with path traversal
    const traversalTar = gzipSync(
      buildTar([
        { name: 'evil-crate-0.1.0/Cargo.toml', content: '[package]\nname = "evil-crate"\n' },
        { name: 'evil-crate-0.1.0/../../etc/passwd', content: 'root:x:0:0' },
      ]),
    )
    expect(
      (
        await call('/api/v1/crates/new', {
          method: 'PUT',
          body: buildPublishBody({ name: 'evil-crate', vers: '0.1.0' }, traversalTar),
        })
      ).status,
    ).toBe(400)

    // Tarball with escaping symlink
    const symlinkTar = gzipSync(
      buildTar([
        { name: 'sym-crate-0.1.0/Cargo.toml', content: '[package]\nname = "sym-crate"\n' },
        { name: 'sym-crate-0.1.0/link', typeflag: '2', linkname: '../../etc/passwd' },
      ]),
    )
    expect(
      (
        await call('/api/v1/crates/new', {
          method: 'PUT',
          body: buildPublishBody({ name: 'sym-crate', vers: '0.1.0' }, symlinkTar),
        })
      ).status,
    ).toBe(400)

    // Tarball missing Cargo.toml
    const noManifestTar = gzipSync(
      buildTar([{ name: 'no-manifest-0.1.0/src/lib.rs', content: 'pub fn x() {}' }]),
    )
    expect(
      (
        await call('/api/v1/crates/new', {
          method: 'PUT',
          body: buildPublishBody({ name: 'no-manifest', vers: '0.1.0' }, noManifestTar),
        })
      ).status,
    ).toBe(400)

    // Wrong top-level prefix
    const wrongPrefixTar = gzipSync(
      buildTar([{ name: 'other-crate-0.1.0/Cargo.toml', content: '[package]\n' }]),
    )
    expect(
      (
        await call('/api/v1/crates/new', {
          method: 'PUT',
          body: buildPublishBody({ name: 'real-crate', vers: '0.1.0' }, wrongPrefixTar),
        })
      ).status,
    ).toBe(400)

    // Invalid semver and reserved names
    expect(
      (
        await call('/api/v1/crates/new', {
          method: 'PUT',
          body: buildPublishBody({ name: 'bad-ver', vers: 'not-semver' }),
        })
      ).status,
    ).toBe(400)

    for (const reserved of ['__proto__', 'prototype', 'constructor']) {
      const res = await call('/api/v1/crates/new', {
        method: 'PUT',
        body: buildPublishBody({ name: reserved, vers: '0.1.0' }),
      })
      expect(res.status).toBe(400)
    }

    expect((await call('/api/v1/crates/new', { method: 'POST' })).status).toBe(405)
    expect((await call('/config.json', { method: 'POST' })).status).toBe(405)
  })
})
