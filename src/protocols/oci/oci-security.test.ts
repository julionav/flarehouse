import { describe, expect, it } from 'vitest'
import type { Identity } from '../../core/access.ts'
import { hex } from '../../core/http.ts'
import { defaultUploadBytes as maxFile } from '../../core/limits'
import { memoryStore } from '../../storage/memory.ts'
import { testRegistry } from '../../../tests/harness.ts'
import { handle } from './index.ts'
import { OCI_INDEX_MEDIA_TYPE, OCI_MANIFEST_MEDIA_TYPE } from './manifest.ts'
import { parseOciRoute } from './route.ts'

const encode = (text: string) => new TextEncoder().encode(text)
const digestOf = async (bytes: Uint8Array) => `sha256:${await hex('SHA-256', bytes)}`

async function pushBlob(call: ReturnType<typeof testRegistry>, repo: string, bytes: Uint8Array) {
  const digest = await digestOf(bytes)
  const res = await call(`/${repo}/blobs/uploads/?digest=${digest}`, {
    method: 'POST',
    body: bytes as BodyInit,
  })
  expect(res.status).toBe(201)
  return digest
}

describe('OCI security, integrity, limits, and grants', () => {
  it('rejects digest mismatches, bad Content-Range, out-of-order offsets, and oversized blobs', async () => {
    const call = testRegistry('oci', handle)
    const data = encode('actual-data')
    const wrongDigest = await digestOf(encode('different-data'))

    // Monolithic digest mismatch
    const badMono = await call(`/sec/app/blobs/uploads/?digest=${wrongDigest}`, {
      method: 'POST',
      body: data,
    })
    expect(badMono.status).toBe(400)
    expect(((await badMono.json()) as { errors: { code: string }[] }).errors[0]!.code).toBe('DIGEST_INVALID')

    // Chunked offset mismatch -> 416
    const start = await call('/sec/app/blobs/uploads/', { method: 'POST' })
    const uploadPath = start.headers.get('location')!.slice('/v2'.length)

    const outOfOrder = await call(uploadPath, {
      method: 'PATCH',
      headers: { 'content-range': '5-8' },
      body: encode('abcd'),
    })
    expect(outOfOrder.status).toBe(416)

    // Content-Range length mismatch -> 400
    const badRangeLen = await call(uploadPath, {
      method: 'PATCH',
      headers: { 'content-range': '0-10' },
      body: encode('short'),
    })
    expect(badRangeLen.status).toBe(400)

    // Oversized Content-Length above configured budget -> 413
    const tooBig = await call(`/sec/app/blobs/uploads/?digest=${wrongDigest}`, {
      method: 'POST',
      headers: { 'content-length': String(maxFile + 1) },
      body: encode('x'),
    })
    expect(tooBig.status).toBe(413)

    // Oversized Content-Range end >= maxFile -> 413
    const tooBigRange = await call(uploadPath, {
      method: 'PATCH',
      headers: { 'content-range': `0-${maxFile}` },
      body: encode('x'),
    })
    expect(tooBigRange.status).toBe(413)
  })

  it('rejects manifests with missing blobs, wrong sizes, external URLs, mediaType confusion, and cross-repo blobs', async () => {
    const store = memoryStore()
    const call = testRegistry('oci', handle, undefined, store)

    const cfg = encode('{}')
    const layer = encode('secret-layer-in-repo-a')
    const cfgDigest = await pushBlob(call, 'repo/b', cfg)
    const layerADigest = await pushBlob(call, 'repo/a', layer)
    const layerBDigest = await pushBlob(call, 'repo/b', layer)

    // Missing layer (exists in repo/a, NOT in repo/b when using a different digest)
    const onlyInA = encode('only-in-a')
    const onlyInADigest = await pushBlob(call, 'repo/a', onlyInA)
    const crossRepoManifest = encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_MANIFEST_MEDIA_TYPE,
        config: { mediaType: 'application/vnd.oci.empty.v1+json', digest: cfgDigest, size: cfg.length },
        layers: [{ mediaType: 'application/octet-stream', digest: onlyInADigest, size: onlyInA.length }],
      }),
    )
    const crossRes = await call('/repo/b/manifests/v1', {
      method: 'PUT',
      headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
      body: crossRepoManifest,
    })
    expect(crossRes.status).toBe(400)
    expect(((await crossRes.json()) as { errors: { code: string }[] }).errors[0]!.code).toBe(
      'MANIFEST_BLOB_UNKNOWN',
    )

    // Wrong declared layer size
    const wrongSizeManifest = encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_MANIFEST_MEDIA_TYPE,
        config: { mediaType: 'application/vnd.oci.empty.v1+json', digest: cfgDigest, size: cfg.length },
        layers: [{ mediaType: 'application/octet-stream', digest: layerBDigest, size: layer.length + 1 }],
      }),
    )
    expect(
      (
        await call('/repo/b/manifests/v1', {
          method: 'PUT',
          headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
          body: wrongSizeManifest,
        })
      ).status,
    ).toBe(400)

    // External URLs in layer descriptor MUST be rejected
    const foreignLayerManifest = encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_MANIFEST_MEDIA_TYPE,
        config: { mediaType: 'application/vnd.oci.empty.v1+json', digest: cfgDigest, size: cfg.length },
        layers: [
          {
            mediaType: 'application/octet-stream',
            digest: layerBDigest,
            size: layer.length,
            urls: ['https://evil.example/layer.tar'],
          },
        ],
      }),
    )
    const foreignRes = await call('/repo/b/manifests/v1', {
      method: 'PUT',
      headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
      body: foreignLayerManifest,
    })
    expect(foreignRes.status).toBe(400)
    expect(((await foreignRes.json()) as { errors: { code: string }[] }).errors[0]!.code).toBe(
      'MANIFEST_INVALID',
    )

    // Content-Type vs JSON mediaType mismatch rejected
    const validManifest = encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_MANIFEST_MEDIA_TYPE,
        config: { mediaType: 'application/vnd.oci.empty.v1+json', digest: cfgDigest, size: cfg.length },
        layers: [{ mediaType: 'application/octet-stream', digest: layerBDigest, size: layer.length }],
      }),
    )
    const mismatchType = await call('/repo/b/manifests/v1', {
      method: 'PUT',
      headers: { 'content-type': OCI_INDEX_MEDIA_TYPE },
      body: validManifest,
    })
    expect(mismatchType.status).toBe(400)

    // Digest reference mismatch on manifest PUT
    const wrongRef = await call(`/repo/b/manifests/${layerADigest}`, {
      method: 'PUT',
      headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
      body: validManifest,
    })
    expect(wrongRef.status).toBe(400)

    // Blob cannot be fetched via /manifests/<blob-digest>
    expect((await call(`/repo/b/manifests/${layerBDigest}`)).status).toBe(404)

    // Valid manifest cannot be fetched via /blobs/<manifest-digest>
    const validPut = await call('/repo/b/manifests/v1', {
      method: 'PUT',
      headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
      body: validManifest,
    })
    expect(validPut.status).toBe(201)
    const manifestDigest = validPut.headers.get('docker-content-digest')!
    expect((await call(`/repo/b/blobs/${manifestDigest}`)).status).toBe(404)

    // Image Index referencing missing child manifest -> 400
    const badIndex = encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_INDEX_MEDIA_TYPE,
        manifests: [{ mediaType: OCI_MANIFEST_MEDIA_TYPE, digest: layerBDigest, size: layer.length }],
      }),
    )
    expect(
      (
        await call('/repo/b/manifests/idx', {
          method: 'PUT',
          headers: { 'content-type': OCI_INDEX_MEDIA_TYPE },
          body: badIndex,
        })
      ).status,
    ).toBe(400)
  })

  it('prevents cross-repo blob mount leaks and enforces granular permissions & upload isolation', async () => {
    const store = memoryStore()
    const ownerCall = testRegistry('oci', handle, undefined, store)
    const secretBlob = encode('private-repo-secret-blob')
    const secretDigest = await pushBlob(ownerCall, 'private/app', secretBlob)

    // Token with read+publish ONLY on public/* (NO read on private/*)
    const publicWriter: Identity = {
      id: 'tok_public_writer',
      owner: false,
      grants: [{ format: 'oci', pattern: 'public/*', actions: ['read', 'publish'] }],
    }
    const writerCall = testRegistry('oci', handle, publicWriter, store)

    // Attempt cross-repo mount from private/app -> must NOT leak existence, must return 202 upload session
    const mountDenied = await writerCall(
      `/public/app/blobs/uploads/?mount=${secretDigest}&from=private/app`,
      { method: 'POST' },
    )
    expect(mountDenied.status).toBe(202)
    expect((await writerCall(`/public/app/blobs/${secretDigest}`)).status).toBe(404)

    // Owner (who CAN read private/app) can cross-repo mount
    const mountAllowed = await ownerCall(
      `/public/app/blobs/uploads/?mount=${secretDigest}&from=private/app`,
      { method: 'POST' },
    )
    expect(mountAllowed.status).toBe(201)
    expect(mountAllowed.headers.get('docker-content-digest')).toBe(secretDigest)

    // Upload session isolation across actors & repos
    const ownerStart = await ownerCall('/public/app/blobs/uploads/', { method: 'POST' })
    const ownerUploadPath = ownerStart.headers.get('location')!.slice('/v2'.length)
    // Different actor cannot read or patch owner's upload session
    expect((await writerCall(ownerUploadPath, { method: 'GET' })).status).toBe(404)
    // Same actor cannot use session ID under a different repository
    const wrongRepoPath = ownerUploadPath.replace('/public/app/', '/private/app/')
    expect((await ownerCall(wrongRepoPath, { method: 'GET' })).status).toBe(404)

    // Read-only token cannot start upload or push manifest, can read allowed repo only
    const reader: Identity = {
      id: 'tok_reader',
      owner: false,
      grants: [{ format: 'oci', pattern: 'public/*', actions: ['read'] }],
    }
    const readerCall = testRegistry('oci', handle, reader, store)
    expect((await readerCall(`/public/app/blobs/${secretDigest}`)).status).toBe(200)
    expect((await readerCall(`/private/app/blobs/${secretDigest}`)).status).toBe(403)
    expect((await readerCall('/public/app/blobs/uploads/', { method: 'POST' })).status).toBe(403)

    // Catalog only lists readable repos
    const readerCatalog = await readerCall('/_catalog')
    expect(await readerCatalog.json()).toEqual({ repositories: ['public/app'] })

    // Publish without manage: can push new manifest+tag, cannot re-tag existing manifest or delete tag
    const cfg = encode('{}')
    const cfgDigest = await pushBlob(writerCall, 'public/app', cfg)
    const manifest = encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_MANIFEST_MEDIA_TYPE,
        config: { mediaType: 'application/vnd.oci.empty.v1+json', digest: cfgDigest, size: cfg.length },
        layers: [],
      }),
    )
    expect(
      (
        await writerCall('/public/app/manifests/v1', {
          method: 'PUT',
          headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
          body: manifest,
        })
      ).status,
    ).toBe(201)

    // Re-tagging existing manifest requires manage
    expect(
      (
        await writerCall('/public/app/manifests/v2', {
          method: 'PUT',
          headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
          body: manifest,
        })
      ).status,
    ).toBe(403)

    // Deleting tag requires manage
    expect((await writerCall('/public/app/manifests/v1', { method: 'DELETE' })).status).toBe(403)
  })

  it('rejects reserved names, percent-encoded traversal, and forbidden manifest keys', async () => {
    const call = testRegistry('oci', handle)
    expect((await call('/constructor/blobs/uploads/', { method: 'POST' })).status).toBe(400)
    expect((await call('/a/prototype/blobs/uploads/', { method: 'POST' })).status).toBe(400)
    expect((await call('/a/b%2fc/blobs/uploads/', { method: 'POST' })).status).toBe(400)
    expect((await call('/a/%2e%2e/blobs/uploads/', { method: 'POST' })).status).toBe(404)
    expect(() => parseOciRoute('/a/%2e%2e/blobs/uploads/')).toThrow('Invalid request path')
    expect((await call('/a/b/manifests/__proto__', { method: 'GET' })).status).toBe(400)
    expect((await call('/a/b/manifests/constructor', { method: 'GET' })).status).toBe(400)
    expect((await call('/a/b/blobs/md5:0123456789abcdef', { method: 'GET' })).status).toBe(400)

    const cfg = encode('{}')
    const cfgDigest = await pushBlob(call, 'safe/repo', cfg)
    const protoManifest = encode(
      `{"schemaVersion":2,"mediaType":"${OCI_MANIFEST_MEDIA_TYPE}","config":{"mediaType":"application/vnd.oci.empty.v1+json","digest":"${cfgDigest}","size":2},"layers":[],"annotations":{"__proto__":"bad"}}`,
    )
    expect(
      (
        await call('/safe/repo/manifests/v1', {
          method: 'PUT',
          headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
          body: protoManifest,
        })
      ).status,
    ).toBe(400)
  })
})
