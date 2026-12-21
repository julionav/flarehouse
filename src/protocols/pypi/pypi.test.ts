import { gzipSync, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { testRegistry } from '../../../tests/harness'
import type { Grant } from '../../contract'
import { owner, type Identity } from '../../core/access'
import { hex } from '../../core/http'
import { registry } from '../../core/registry'
import { memoryStore } from '../../storage/memory'
import { handle } from './index'
import { SIMPLE_HTML_TYPE, SIMPLE_JSON_TYPE } from './model'

const encoder = new TextEncoder()

function scopedIdentity(id: string, grants: Grant[]): Identity {
  return { id, owner: false, grants }
}

function buildTar(entries: Array<{ name: string; content: string }>): Uint8Array {
  const blocks: Uint8Array[] = []
  for (const entry of entries) {
    const data = encoder.encode(entry.content)
    const header = new Uint8Array(512)
    header.set(encoder.encode(entry.name).subarray(0, 100), 0)
    header.set(encoder.encode('0000644\0'), 100)
    header.set(encoder.encode('0000000\0'), 108)
    header.set(encoder.encode('0000000\0'), 116)
    header.set(encoder.encode(`${data.byteLength.toString(8).padStart(11, '0')}\0`), 124)
    header.set(encoder.encode('00000000000\0'), 136)
    header.fill(0x20, 148, 156)
    header[156] = 0x30
    header.set(encoder.encode('ustar\0'), 257)
    header.set(encoder.encode('00'), 263)
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]
    header.set(encoder.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148)
    blocks.push(header, data)
    const pad = (512 - (data.byteLength % 512)) % 512
    if (pad > 0) blocks.push(new Uint8Array(pad))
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

function makeWheel(
  pkgName: string,
  version: string,
  options?: { tag?: string; requiresPython?: string; metaName?: string; metaVersion?: string },
): { bytes: Uint8Array<ArrayBuffer>; metadataBytes: Uint8Array<ArrayBuffer> } {
  const mod = pkgName.toLowerCase().replace(/[-_.]+/g, '_')
  const distInfo = `${mod}-${version}.dist-info`
  const metaText = [
    'Metadata-Version: 2.1',
    `Name: ${options?.metaName ?? pkgName}`,
    `Version: ${options?.metaVersion ?? version}`,
    ...(options?.requiresPython ? [`Requires-Python: ${options.requiresPython}`] : []),
    `Summary: Fixture ${options?.tag ?? 'v1'}`,
    '',
  ].join('\n')
  const metadataBytes = new Uint8Array(encoder.encode(metaText))
  const raw = zipSync({
    [`${mod}/__init__.py`]: encoder.encode(`VALUE = '${options?.tag ?? 'v1'}'\n`),
    [`${distInfo}/METADATA`]: metadataBytes,
    [`${distInfo}/WHEEL`]: encoder.encode('Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n'),
    [`${distInfo}/RECORD`]: encoder.encode(`${distInfo}/RECORD,,\n`),
  })
  return { bytes: new Uint8Array(raw), metadataBytes }
}

function makeTarGzSdist(
  pkgName: string,
  version: string,
  options?: { tag?: string; requiresPython?: string },
): Uint8Array<ArrayBuffer> {
  const mod = pkgName.toLowerCase().replace(/[-_.]+/g, '_')
  const root = `${mod}-${version}`
  const pkgInfo = [
    'Metadata-Version: 2.1',
    `Name: ${pkgName}`,
    `Version: ${version}`,
    ...(options?.requiresPython ? [`Requires-Python: ${options.requiresPython}`] : []),
    '',
  ].join('\n')
  return new Uint8Array(
    gzipSync(
      buildTar([
        { name: `${root}/PKG-INFO`, content: pkgInfo },
        { name: `${root}/${mod}/__init__.py`, content: `VALUE = '${options?.tag ?? 'v1'}'\n` },
      ]),
    ),
  )
}

function makeZipSdist(pkgName: string, version: string): Uint8Array<ArrayBuffer> {
  const mod = pkgName.toLowerCase().replace(/[-_.]+/g, '_')
  const root = `${mod}-${version}`
  const raw = zipSync({
    [`${root}/PKG-INFO`]: encoder.encode(`Metadata-Version: 2.1\nName: ${pkgName}\nVersion: ${version}\n`),
    [`${root}/${mod}/__init__.py`]: encoder.encode('VALUE = "zip"\n'),
  })
  return new Uint8Array(raw)
}

async function buildUploadForm(options: {
  name: string
  version: string
  filename: string
  bytes: Uint8Array<ArrayBuffer>
  requiresPython?: string
  sha256?: string
  action?: string
}): Promise<FormData> {
  const form = new FormData()
  form.set(':action', options.action ?? 'file_upload')
  form.set('protocol_version', '1')
  form.set('name', options.name)
  form.set('version', options.version)
  if (options.requiresPython) form.set('requires_python', options.requiresPython)
  if (options.sha256 !== undefined) {
    form.set('sha256_digest', options.sha256)
  } else {
    form.set('sha256_digest', await hex('SHA-256', options.bytes))
  }
  form.set('content', new File([options.bytes], options.filename))
  return form
}

describe('PyPI protocol adapter', () => {
  it('supports multi-file releases, PEP 503/691/658/714/592, metadata sidecars, Range, and downloads', async () => {
    const store = memoryStore()
    const call = testRegistry('pypi', handle, owner, store)
    const wheel = makeWheel('My_Demo.Pkg', '0.1.0', { tag: 'a', requiresPython: '>=3.10,<4' })
    const wheelTampered = makeWheel('My_Demo.Pkg', '0.1.0', { tag: 'b', requiresPython: '>=3.10,<4' })
    const sdistBytes = makeTarGzSdist('My_Demo.Pkg', '0.1.0', { requiresPython: '>=3.10,<4' })
    const zipSdistBytes = makeZipSdist('My_Demo.Pkg', '0.1.0')

    const wheelSha = await hex('SHA-256', wheel.bytes)
    const metaSha = await hex('SHA-256', wheel.metadataBytes)
    const sdistSha = await hex('SHA-256', sdistBytes)

    // Upload wheel via /legacy/ WITHOUT requires_python form field (extracted from METADATA fallback)
    const upWheel = await call('/legacy/', {
      method: 'POST',
      body: await buildUploadForm({
        name: 'My_Demo.Pkg',
        version: '0.1.0',
        filename: 'my_demo_pkg-0.1.0-py3-none-any.whl',
        bytes: wheel.bytes,
      }),
    })
    expect(upWheel.status).toBe(200)

    // Append .tar.gz and .zip sdists to the same release
    const upSdist = await call('/', {
      method: 'POST',
      body: await buildUploadForm({
        name: 'my-demo-pkg',
        version: '0.1.0',
        filename: 'my_demo_pkg-0.1.0.tar.gz',
        bytes: sdistBytes,
      }),
    })
    expect(upSdist.status).toBe(200)

    const upZipSdist = await call('/legacy/', {
      method: 'POST',
      body: await buildUploadForm({
        name: 'my-demo-pkg',
        version: '0.1.0',
        filename: 'my_demo_pkg-0.1.0.zip',
        bytes: zipSdistBytes,
      }),
    })
    expect(upZipSdist.status).toBe(200)

    // Conflicting duplicate file upload rejected (immutable)
    const dupWheel = await call('/legacy/', {
      method: 'POST',
      body: await buildUploadForm({
        name: 'my-demo-pkg',
        version: '0.1.0',
        filename: 'my_demo_pkg-0.1.0-py3-none-any.whl',
        bytes: wheelTampered.bytes,
      }),
    })
    expect(dupWheel.status).toBe(409)

    // Root Simple index (PEP 691 JSON & HTML)
    const rootJson = await call('/simple/', {
      headers: { accept: `${SIMPLE_JSON_TYPE}, ${SIMPLE_HTML_TYPE};q=0.2, text/html;q=0.01` },
    })
    expect(rootJson.status).toBe(200)
    expect(rootJson.headers.get('content-type')).toBe(SIMPLE_JSON_TYPE)
    expect(rootJson.headers.get('vary')).toBe('Accept')
    expect(await rootJson.json()).toEqual({
      meta: { 'api-version': '1.1' },
      projects: [{ name: 'my-demo-pkg' }],
    })

    const rootHtml = await call('/simple/')
    expect(rootHtml.status).toBe(200)
    expect(await rootHtml.text()).toContain('http://127.0.0.1:8787/pypi/simple/my-demo-pkg/')

    // Project Simple index (PEP 691 JSON) exposes PEP 658/714 core-metadata & hides .metadata from files[]
    const projJson = await call('/simple/My_Demo.Pkg/', {
      headers: { accept: SIMPLE_JSON_TYPE },
    })
    expect(projJson.status).toBe(200)
    const etagJson = projJson.headers.get('etag')
    expect(etagJson).toBeTruthy()
    const payload = (await projJson.json()) as {
      meta: { 'api-version': string }
      name: string
      files: Array<Record<string, unknown>>
    }
    expect(payload.name).toBe('my-demo-pkg')
    expect(payload.files).toHaveLength(3)
    expect(payload.files[0]).toMatchObject({
      filename: 'my_demo_pkg-0.1.0-py3-none-any.whl',
      url: 'http://127.0.0.1:8787/pypi/packages/my-demo-pkg/0.1.0/my_demo_pkg-0.1.0-py3-none-any.whl',
      hashes: { sha256: wheelSha },
      'requires-python': '>=3.10,<4',
      'core-metadata': { sha256: metaSha },
      'data-dist-info-metadata': { sha256: metaSha },
      yanked: false,
      size: wheel.bytes.byteLength,
    })
    expect(payload.files[1]).toMatchObject({
      filename: 'my_demo_pkg-0.1.0.tar.gz',
      hashes: { sha256: sdistSha },
    })
    expect(payload.files[1]['core-metadata']).toBeUndefined()

    // Download PEP 658 .metadata sidecar directly and verify bytes & grant enforcement
    const metaRes = await call('/packages/my-demo-pkg/0.1.0/my_demo_pkg-0.1.0-py3-none-any.whl.metadata')
    expect(metaRes.status).toBe(200)
    expect(metaRes.headers.get('content-type')).toContain('text/plain')
    expect(new Uint8Array(await metaRes.arrayBuffer())).toEqual(wheel.metadataBytes)

    // Project Simple index HTML escapes requires-python & exposes PEP 658/714 attributes
    const projHtml = await call('/simple/my-demo-pkg/', {
      headers: { accept: SIMPLE_HTML_TYPE },
    })
    expect(projHtml.status).toBe(200)
    const html = await projHtml.text()
    expect(html).toContain(`#sha256=${wheelSha}`)
    expect(html).toContain('data-requires-python="&gt;=3.10,&lt;4"')
    expect(html).toContain(`data-core-metadata="sha256=${metaSha}"`)
    expect(html).toContain(`data-dist-info-metadata="sha256=${metaSha}"`)
    expect(html).not.toContain('data-yanked')

    // Conditional cached read returns 304 when authorized, 403 when unauthorized
    expect(
      (
        await call('/simple/my-demo-pkg/', {
          headers: { accept: SIMPLE_JSON_TYPE, 'if-none-match': etagJson! },
        })
      ).status,
    ).toBe(304)

    const otherReader = testRegistry(
      'pypi',
      handle,
      scopedIdentity('other', [{ format: 'pypi', pattern: 'other-pkg', actions: ['read'] }]),
      store,
    )
    expect(
      (
        await otherReader('/simple/my-demo-pkg/', {
          headers: { accept: SIMPLE_JSON_TYPE, 'if-none-match': etagJson! },
        })
      ).status,
    ).toBe(403)
    expect(
      (await otherReader('/packages/my-demo-pkg/0.1.0/my_demo_pkg-0.1.0-py3-none-any.whl.metadata')).status,
    ).toBe(403)

    // Yanked release via real core reflects PEP 592 in both JSON and HTML
    const reg = registry({
      origin: 'http://127.0.0.1:8787',
      format: 'pypi',
      request: new Request('http://127.0.0.1:8787/pypi/'),
      identity: owner,
      store,
    })
    await reg.yank('my-demo-pkg', '0.1.0', true)

    const yankedJson = await call('/simple/my-demo-pkg/', {
      headers: { accept: SIMPLE_JSON_TYPE, 'if-none-match': etagJson! },
    })
    expect(yankedJson.status).toBe(200)
    expect(((await yankedJson.json()) as { files: Array<{ yanked: boolean }> }).files[0].yanked).toBe(true)
    expect(await (await call('/simple/my-demo-pkg/')).text()).toContain('data-yanked=""')

    // Download wheel, Range request, and sdist
    const dlWheel = await call('/packages/my-demo-pkg/0.1.0/my_demo_pkg-0.1.0-py3-none-any.whl')
    expect(dlWheel.status).toBe(200)
    expect(new Uint8Array(await dlWheel.arrayBuffer())).toEqual(wheel.bytes)

    const rangeDl = await call('/packages/my-demo-pkg/0.1.0/my_demo_pkg-0.1.0-py3-none-any.whl', {
      headers: { range: 'bytes=0-3' },
    })
    expect(rangeDl.status).toBe(206)
    expect(new Uint8Array(await rangeDl.arrayBuffer())).toEqual(wheel.bytes.slice(0, 4))
  })

  it('allows publish-only token to upload multi-file releases without read grant and checks auth before unpack', async () => {
    const store = memoryStore()
    const pubClient = testRegistry(
      'pypi',
      handle,
      scopedIdentity('pub', [{ format: 'pypi', pattern: 'publish-only', actions: ['publish'] }]),
      store,
    )
    const readClient = testRegistry(
      'pypi',
      handle,
      scopedIdentity('read', [{ format: 'pypi', pattern: 'publish-only', actions: ['read'] }]),
      store,
    )

    // Unauthorized client gets 403 even on corrupt archive (permission checked before unpack)
    expect(
      (
        await readClient('/legacy/', {
          method: 'POST',
          body: await buildUploadForm({
            name: 'publish-only',
            version: '1.0.0a1',
            filename: 'publish_only-1.0.0a1-py3-none-any.whl',
            bytes: new Uint8Array([1, 2, 3, 4]),
          }),
        })
      ).status,
    ).toBe(403)

    const up1 = await pubClient('/legacy/', {
      method: 'POST',
      body: await buildUploadForm({
        name: 'publish-only',
        version: '1.0.0a1',
        filename: 'publish_only-1.0.0a1-py3-none-any.whl',
        bytes: makeWheel('publish-only', '1.0.0a1').bytes,
      }),
    })
    expect(up1.status).toBe(200)

    const up2 = await pubClient('/legacy/', {
      method: 'POST',
      body: await buildUploadForm({
        name: 'publish-only',
        version: '1.0.0a1',
        filename: 'publish_only-1.0.0a1.tar.gz',
        bytes: makeTarGzSdist('publish-only', '1.0.0a1'),
      }),
    })
    expect(up2.status).toBe(200)

    expect((await pubClient('/simple/publish-only/')).status).toBe(403)
    expect(
      (await pubClient('/packages/publish-only/1.0.0a1/publish_only-1.0.0a1-py3-none-any.whl')).status,
    ).toBe(403)
    expect((await readClient('/simple/publish-only/')).status).toBe(200)
  })

  it('rejects forged metadata, archive traversal, bad digests, mismatched filenames, reserved names, and 406 Accept', async () => {
    const call = testRegistry('pypi', handle)

    // Accept negotiation edge cases
    expect((await call('/simple/', { headers: { accept: 'application/xml' } })).status).toBe(406)
    expect((await call('/simple/', { headers: { accept: '*/*;q=0' } })).status).toBe(406)
    const fallbackHtml = await call('/simple/', {
      headers: { accept: `${SIMPLE_JSON_TYPE};q=0, text/html;q=1` },
    })
    expect(fallbackHtml.status).toBe(200)
    expect(fallbackHtml.headers.get('content-type')).toContain('text/html')

    // Wheel with mismatched Name inside METADATA
    const forgedWheel = makeWheel('good-pkg', '0.1.0', { metaName: 'other-pkg' })
    expect(
      (
        await call('/legacy/', {
          method: 'POST',
          body: await buildUploadForm({
            name: 'good-pkg',
            version: '0.1.0',
            filename: 'good_pkg-0.1.0-py3-none-any.whl',
            bytes: forgedWheel.bytes,
          }),
        })
      ).status,
    ).toBe(400)

    // Wheel missing .dist-info/WHEEL
    const incompleteWheel = new Uint8Array(
      zipSync({
        'good_pkg-0.1.0.dist-info/METADATA': encoder.encode(
          'Metadata-Version: 2.1\nName: good-pkg\nVersion: 0.1.0\n',
        ),
      }),
    )
    expect(
      (
        await call('/legacy/', {
          method: 'POST',
          body: await buildUploadForm({
            name: 'good-pkg',
            version: '0.1.0',
            filename: 'good_pkg-0.1.0-py3-none-any.whl',
            bytes: incompleteWheel,
          }),
        })
      ).status,
    ).toBe(400)

    // Wheel with path traversal entry
    const traversalWheel = new Uint8Array(
      zipSync({
        'good_pkg-0.1.0.dist-info/METADATA': encoder.encode(
          'Metadata-Version: 2.1\nName: good-pkg\nVersion: 0.1.0\n',
        ),
        'good_pkg-0.1.0.dist-info/WHEEL': encoder.encode('Wheel-Version: 1.0\n'),
        '../escape.py': encoder.encode('evil = 1\n'),
      }),
    )
    expect(
      (
        await call('/legacy/', {
          method: 'POST',
          body: await buildUploadForm({
            name: 'good-pkg',
            version: '0.1.0',
            filename: 'good_pkg-0.1.0-py3-none-any.whl',
            bytes: traversalWheel,
          }),
        })
      ).status,
    ).toBe(400)

    // Sdist .tar.gz with path traversal
    const traversalSdist = new Uint8Array(
      gzipSync(
        buildTar([
          {
            name: 'good_pkg-0.1.0/PKG-INFO',
            content: 'Metadata-Version: 2.1\nName: good-pkg\nVersion: 0.1.0\n',
          },
          { name: 'good_pkg-0.1.0/../../evil.py', content: 'x = 1\n' },
        ]),
      ),
    )
    expect(
      (
        await call('/legacy/', {
          method: 'POST',
          body: await buildUploadForm({
            name: 'good-pkg',
            version: '0.1.0',
            filename: 'good_pkg-0.1.0.tar.gz',
            bytes: traversalSdist,
          }),
        })
      ).status,
    ).toBe(400)

    // SHA-256 mismatch
    expect(
      (
        await call('/legacy/', {
          method: 'POST',
          body: await buildUploadForm({
            name: 'my-pkg',
            version: '0.1.0',
            filename: 'my_pkg-0.1.0-py3-none-any.whl',
            bytes: makeWheel('my-pkg', '0.1.0').bytes,
            sha256: '0'.repeat(64),
          }),
        })
      ).status,
    ).toBe(400)

    // Filename belongs to another package / version
    expect(
      (
        await call('/legacy/', {
          method: 'POST',
          body: await buildUploadForm({
            name: 'good-pkg',
            version: '0.1.0',
            filename: 'evil_pkg-0.1.0-py3-none-any.whl',
            bytes: makeWheel('evil-pkg', '0.1.0').bytes,
          }),
        })
      ).status,
    ).toBe(400)

    expect(
      (
        await call('/legacy/', {
          method: 'POST',
          body: await buildUploadForm({
            name: 'good-pkg',
            version: '0.1.0',
            filename: 'good_pkg-0.2.0-py3-none-any.whl',
            bytes: makeWheel('good-pkg', '0.2.0').bytes,
          }),
        })
      ).status,
    ).toBe(400)

    // Reserved names, bad :action, wrong methods
    for (const reserved of ['__proto__', 'prototype', 'constructor']) {
      expect(
        (
          await call('/legacy/', {
            method: 'POST',
            body: await buildUploadForm({
              name: reserved,
              version: '0.1.0',
              filename: `${reserved}-0.1.0-py3-none-any.whl`,
              bytes: new Uint8Array([0x50, 0x4b, 0x05, 0x06]),
            }),
          })
        ).status,
      ).toBe(400)
    }

    expect(
      (
        await call('/legacy/', {
          method: 'POST',
          body: await buildUploadForm({
            name: 'good-pkg',
            version: '0.1.0',
            filename: 'good_pkg-0.1.0-py3-none-any.whl',
            bytes: makeWheel('good-pkg', '0.1.0').bytes,
            action: 'doc_upload',
          }),
        })
      ).status,
    ).toBe(400)

    expect((await call('/legacy/', { method: 'GET' })).status).toBe(405)
    expect((await call('/simple/', { method: 'POST' })).status).toBe(405)
  })
})
