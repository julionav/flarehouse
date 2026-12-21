import { describe, expect, it } from 'vitest'
import { hex } from '../../core/http.ts'
import { memoryStore } from '../../storage/memory.ts'
import { testRegistry } from '../../../tests/harness.ts'
import { handle } from './index.ts'
import {
  DOCKER_MANIFEST_LIST_MEDIA_TYPE,
  DOCKER_MANIFEST_V2_MEDIA_TYPE,
  OCI_INDEX_MEDIA_TYPE,
  OCI_MANIFEST_MEDIA_TYPE,
} from './manifest.ts'

const encode = (text: string) => new TextEncoder().encode(text)

async function sha256Digest(bytes: Uint8Array): Promise<string> {
  return `sha256:${await hex('SHA-256', bytes)}`
}

async function uploadBlob(
  call: ReturnType<typeof testRegistry>,
  repo: string,
  bytes: Uint8Array,
): Promise<string> {
  const digest = await sha256Digest(bytes)
  const start = await call(`/${repo}/blobs/uploads/`, { method: 'POST' })
  expect(start.status).toBe(202)
  const location = start.headers.get('location')
  expect(location).toMatch(new RegExp(`^/v2/${repo}/blobs/uploads/`))
  const uploadPath = location!.slice('/v2'.length)
  const finish = await call(`${uploadPath}?digest=${digest}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' },
    body: bytes as BodyInit,
  })
  expect(finish.status).toBe(201)
  expect(finish.headers.get('docker-content-digest')).toBe(digest)
  return digest
}

describe('OCI Distribution protocol', () => {
  it('answers /v2/ base check for GET and HEAD and rejects unsupported methods', async () => {
    const call = testRegistry('oci', handle)
    const get = await call('/')
    expect(get.status).toBe(200)
    expect(get.headers.get('docker-distribution-api-version')).toBe('registry/2.0')
    expect(await get.json()).toEqual({})

    const head = await call('/', { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers.get('docker-distribution-api-version')).toBe('registry/2.0')
    expect(await head.text()).toBe('')

    const post = await call('/', { method: 'POST' })
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toContain('GET')
  })

  it('supports monolithic single-request blob upload, HEAD, GET, Range, and ETag 304', async () => {
    const call = testRegistry('oci', handle)
    const payload = encode('hello-oci-monolithic-blob')
    const digest = await sha256Digest(payload)

    const missing = await call(`/demo/app/blobs/${digest}`, { method: 'HEAD' })
    expect(missing.status).toBe(404)
    expect(await missing.text()).toBe('')

    const missingGet = await call(`/demo/app/blobs/${digest}`)
    expect(missingGet.status).toBe(404)
    expect(await missingGet.json()).toEqual({
      errors: [{ code: 'BLOB_UNKNOWN', message: 'Blob unknown to registry' }],
    })

    const created = await call(`/demo/app/blobs/uploads/?digest=${digest}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(payload.byteLength),
      },
      body: payload,
    })
    expect(created.status).toBe(201)
    expect(created.headers.get('location')).toBe(`/v2/demo/app/blobs/${digest}`)
    expect(created.headers.get('docker-content-digest')).toBe(digest)

    const head = await call(`/demo/app/blobs/${digest}`, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe(String(payload.byteLength))
    expect(head.headers.get('docker-content-digest')).toBe(digest)
    const etag = head.headers.get('etag')!
    expect(etag).toBeTruthy()

    const full = await call(`/demo/app/blobs/${digest}`)
    expect(full.status).toBe(200)
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(payload)

    const partial = await call(`/demo/app/blobs/${digest}`, {
      headers: { range: 'bytes=0-4' },
    })
    expect(partial.status).toBe(206)
    expect(await partial.text()).toBe('hello')
    expect(partial.headers.get('docker-content-digest')).toBe(digest)

    const notModified = await call(`/demo/app/blobs/${digest}`, {
      headers: { 'if-none-match': etag },
    })
    expect(notModified.status).toBe(304)
    expect(notModified.headers.get('docker-content-digest')).toBe(digest)

    // Idempotent re-upload of identical blob succeeds
    const reupload = await call(`/demo/app/blobs/uploads/?digest=${digest}`, {
      method: 'POST',
      body: payload,
    })
    expect(reupload.status).toBe(201)
  })

  it('supports resumable chunked uploads with PATCH Content-Range, GET status, final PUT, and DELETE cancel', async () => {
    const call = testRegistry('oci', handle)
    const part1 = encode('chunk-one-')
    const part2 = encode('chunk-two-')
    const part3 = encode('chunk-three')
    const combined = new Uint8Array(part1.length + part2.length + part3.length)
    combined.set(part1, 0)
    combined.set(part2, part1.length)
    combined.set(part3, part1.length + part2.length)
    const digest = await sha256Digest(combined)

    const start = await call('/team/resumable/blobs/uploads/', { method: 'POST' })
    expect(start.status).toBe(202)
    expect(start.headers.get('range')).toBe('0-0')
    const uuid = start.headers.get('docker-upload-uuid')
    expect(uuid).toBeTruthy()
    const uploadPath = start.headers.get('location')!.slice('/v2'.length)

    // Check initial status
    const status0 = await call(uploadPath, { method: 'GET' })
    expect(status0.status).toBe(204)
    expect(status0.headers.get('range')).toBe('0-0')

    // Upload chunk 1 with Content-Range
    const patch1 = await call(uploadPath, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/octet-stream',
        'content-range': `0-${part1.length - 1}`,
        'content-length': String(part1.length),
      },
      body: part1,
    })
    expect(patch1.status).toBe(202)
    expect(patch1.headers.get('range')).toBe(`0-${part1.length - 1}`)

    // Query resume offset via GET
    const status1 = await call(uploadPath, { method: 'GET' })
    expect(status1.status).toBe(204)
    expect(status1.headers.get('range')).toBe(`0-${part1.length - 1}`)

    // Upload chunk 2 as streamed PATCH without Content-Range
    const patch2 = await call(uploadPath, {
      method: 'PATCH',
      headers: { 'content-type': 'application/octet-stream' },
      body: part2,
    })
    expect(patch2.status).toBe(202)
    expect(patch2.headers.get('range')).toBe(`0-${part1.length + part2.length - 1}`)

    // Finalize with chunk 3 in PUT body and Content-Range
    const start3 = part1.length + part2.length
    const finish = await call(`${uploadPath}?digest=${digest}`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/octet-stream',
        'content-range': `${start3}-${combined.length - 1}`,
        'content-length': String(part3.length),
      },
      body: part3,
    })
    expect(finish.status).toBe(201)
    expect(finish.headers.get('docker-content-digest')).toBe(digest)

    // Session is removed after completion
    const afterDone = await call(uploadPath, { method: 'GET' })
    expect(afterDone.status).toBe(404)

    // Verify assembled blob bytes
    const fetched = await call(`/team/resumable/blobs/${digest}`)
    expect(fetched.status).toBe(200)
    expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(combined)

    // Cancel an active upload session
    const cancelStart = await call('/team/resumable/blobs/uploads/', { method: 'POST' })
    const cancelPath = cancelStart.headers.get('location')!.slice('/v2'.length)
    const cancelled = await call(cancelPath, { method: 'DELETE' })
    expect(cancelled.status).toBe(204)
    const afterCancel = await call(cancelPath, { method: 'GET' })
    expect(afterCancel.status).toBe(404)
  })

  it('supports empty blobs (0 bytes) as used by empty OCI configs/files', async () => {
    const call = testRegistry('oci', handle)
    const empty = new Uint8Array(0)
    const digest = await uploadBlob(call, 'empty/repo', empty)
    const res = await call(`/empty/repo/blobs/${digest}`)
    expect(res.status).toBe(200)
    expect((await res.arrayBuffer()).byteLength).toBe(0)
  })

  it('pushes, pulls, re-tags, lists, and deletes tags for OCI and Docker manifests and indexes', async () => {
    const store = memoryStore()
    const call = testRegistry('oci', handle, undefined, store)
    const repo = 'org/service'

    const configBytes = encode('{}')
    const layer1Bytes = encode('layer-payload-v1')
    const layer2Bytes = encode('layer-payload-v2')
    const configDigest = await uploadBlob(call, repo, configBytes)
    const layer1Digest = await uploadBlob(call, repo, layer1Bytes)
    const layer2Digest = await uploadBlob(call, repo, layer2Bytes)

    // 1. OCI Image Manifest v1
    const ociManifestBytes = encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_MANIFEST_MEDIA_TYPE,
        artifactType: 'application/vnd.example.artifact',
        config: {
          mediaType: 'application/vnd.oci.empty.v1+json',
          digest: configDigest,
          size: configBytes.byteLength,
          data: 'e30=',
        },
        layers: [
          {
            mediaType: 'application/vnd.example.file',
            digest: layer1Digest,
            size: layer1Bytes.byteLength,
          },
        ],
        annotations: { 'org.opencontainers.image.title': 'hello.txt' },
      }),
    )
    const ociDigest = await sha256Digest(ociManifestBytes)

    const putV1 = await call(`/${repo}/manifests/v1`, {
      method: 'PUT',
      headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
      body: ociManifestBytes,
    })
    expect(putV1.status).toBe(201)
    expect(putV1.headers.get('docker-content-digest')).toBe(ociDigest)
    expect(putV1.headers.get('location')).toBe(`/v2/${repo}/manifests/${ociDigest}`)

    // Pull by tag and by digest
    const getByTag = await call(`/${repo}/manifests/v1`)
    expect(getByTag.status).toBe(200)
    expect(getByTag.headers.get('content-type')).toBe(OCI_MANIFEST_MEDIA_TYPE)
    expect(getByTag.headers.get('docker-content-digest')).toBe(ociDigest)
    expect(new Uint8Array(await getByTag.arrayBuffer())).toEqual(ociManifestBytes)

    const headByDigest = await call(`/${repo}/manifests/${ociDigest}`, { method: 'HEAD' })
    expect(headByDigest.status).toBe(200)
    expect(headByDigest.headers.get('content-length')).toBe(String(ociManifestBytes.byteLength))

    // ORAS tag flow: PUT exact same manifest bytes to a new tag v1-alias
    const retag = await call(`/${repo}/manifests/v1-alias`, {
      method: 'PUT',
      headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
      body: ociManifestBytes,
    })
    expect(retag.status).toBe(201)
    expect(retag.headers.get('docker-content-digest')).toBe(ociDigest)

    // 2. Docker Schema 2 Manifest
    const dockerManifestBytes = encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: DOCKER_MANIFEST_V2_MEDIA_TYPE,
        config: {
          mediaType: 'application/vnd.docker.container.image.v1+json',
          digest: configDigest,
          size: configBytes.byteLength,
        },
        layers: [
          {
            mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip',
            digest: layer2Digest,
            size: layer2Bytes.byteLength,
          },
        ],
      }),
    )
    const dockerDigest = await sha256Digest(dockerManifestBytes)

    const putDocker = await call(`/${repo}/manifests/docker-v2`, {
      method: 'PUT',
      headers: { 'content-type': DOCKER_MANIFEST_V2_MEDIA_TYPE },
      body: dockerManifestBytes,
    })
    expect(putDocker.status).toBe(201)
    expect(putDocker.headers.get('docker-content-digest')).toBe(dockerDigest)

    // 3. OCI Image Index referencing both manifests
    const indexBytes = encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_INDEX_MEDIA_TYPE,
        manifests: [
          {
            mediaType: OCI_MANIFEST_MEDIA_TYPE,
            digest: ociDigest,
            size: ociManifestBytes.byteLength,
            platform: { architecture: 'amd64', os: 'linux' },
          },
          {
            mediaType: DOCKER_MANIFEST_V2_MEDIA_TYPE,
            digest: dockerDigest,
            size: dockerManifestBytes.byteLength,
            platform: { architecture: 'arm64', os: 'linux' },
          },
        ],
      }),
    )
    const indexDigest = await sha256Digest(indexBytes)
    const putIndex = await call(`/${repo}/manifests/latest`, {
      method: 'PUT',
      headers: { 'content-type': OCI_INDEX_MEDIA_TYPE },
      body: indexBytes,
    })
    expect(putIndex.status).toBe(201)
    expect(putIndex.headers.get('docker-content-digest')).toBe(indexDigest)

    // 4. Docker Manifest List V2 Schema 2
    const listBytes = encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: DOCKER_MANIFEST_LIST_MEDIA_TYPE,
        manifests: [
          {
            mediaType: DOCKER_MANIFEST_V2_MEDIA_TYPE,
            digest: dockerDigest,
            size: dockerManifestBytes.byteLength,
          },
        ],
      }),
    )
    const putList = await call(`/${repo}/manifests/multi`, {
      method: 'PUT',
      headers: { 'content-type': DOCKER_MANIFEST_LIST_MEDIA_TYPE },
      body: listBytes,
    })
    expect(putList.status).toBe(201)

    // 5. Tag list and pagination
    const allTags = await call(`/${repo}/tags/list`)
    expect(allTags.status).toBe(200)
    expect(await allTags.json()).toEqual({
      name: repo,
      tags: ['docker-v2', 'latest', 'multi', 'v1', 'v1-alias'],
    })

    const page1 = await call(`/${repo}/tags/list?n=2`)
    expect(page1.status).toBe(200)
    expect(await page1.json()).toEqual({ name: repo, tags: ['docker-v2', 'latest'] })
    expect(page1.headers.get('link')).toBe(`</v2/${repo}/tags/list?n=2&last=latest>; rel="next"`)

    const page2 = await call(`/${repo}/tags/list?n=2&last=latest`)
    expect(page2.status).toBe(200)
    expect(await page2.json()).toEqual({ name: repo, tags: ['multi', 'v1'] })

    // 6. Catalog
    const catalog = await call('/_catalog')
    expect(catalog.status).toBe(200)
    expect(await catalog.json()).toEqual({ repositories: [repo] })

    // 7. Delete tag works (202), but deleting immutable manifest digest or blob returns 405
    const delTag = await call(`/${repo}/manifests/v1-alias`, { method: 'DELETE' })
    expect(delTag.status).toBe(202)
    expect((await call(`/${repo}/manifests/v1-alias`)).status).toBe(404)
    expect((await call(`/${repo}/manifests/${ociDigest}`)).status).toBe(200)

    const delDigest = await call(`/${repo}/manifests/${ociDigest}`, { method: 'DELETE' })
    expect(delDigest.status).toBe(405)

    const delBlob = await call(`/${repo}/blobs/${layer1Digest}`, { method: 'DELETE' })
    expect(delBlob.status).toBe(405)
  })
})
