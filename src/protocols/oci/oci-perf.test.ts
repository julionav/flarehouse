import { describe, expect, it } from 'vitest'
import { hex } from '../../core/http.ts'
import { memoryStore } from '../../storage/memory.ts'
import type { Store } from '../../storage/store.ts'
import { testRegistry } from '../../../tests/harness.ts'
import { handle } from './index.ts'
import { OCI_MANIFEST_MEDIA_TYPE } from './manifest.ts'

const encode = (text: string) => new TextEncoder().encode(text)
const digestOf = async (bytes: Uint8Array) => `sha256:${await hex('SHA-256', bytes)}`

function countingStore(base: Store = memoryStore()) {
  const counts = { gets: 0, puts: 0, deletes: 0, packageGets: 0, uploadPuts: 0, finalizePuts: 0 }
  const store: Store = {
    async get(key) {
      counts.gets++
      if (key.startsWith('packages/')) counts.packageGets++
      return base.get(key)
    },
    async put(key, value, expected) {
      counts.puts++
      if (key.startsWith('uploads/')) {
        if (typeof value === 'string' && expected && JSON.parse(value).closing) counts.finalizePuts++
        else counts.uploadPuts++
      }
      return base.put(key, value, expected)
    },
    async delete(key) {
      counts.deletes++
      return base.delete(key)
    },
    keys(prefix) {
      return base.keys(prefix)
    },
  }
  const reset = () => {
    counts.gets = 0
    counts.puts = 0
    counts.deletes = 0
    counts.packageGets = 0
    counts.uploadPuts = 0
    counts.finalizePuts = 0
  }
  return { store, counts, reset }
}

describe('OCI storage efficiency, 416 recovery, and concurrency', () => {
  it('avoids redundant store reads and upload writes on hot paths', async () => {
    const { store, counts, reset } = countingStore()
    const call = testRegistry('oci', handle, undefined, store)
    const repo = 'perf/app'

    const cfg = encode('{}')
    const blob = encode('two-step-oras-blob-payload')
    const cfgDigest = await digestOf(cfg)
    const blobDigest = await digestOf(blob)

    // Seed config
    expect(
      (await call(`/${repo}/blobs/uploads/?digest=${cfgDigest}`, { method: 'POST', body: cfg })).status,
    ).toBe(201)

    // 1. ORAS two-step upload: POST + PUT ?digest= must NOT write the blob into uploads/ before publishing
    const start = await call(`/${repo}/blobs/uploads/`, { method: 'POST' })
    expect(start.status).toBe(202)
    const uploadPath = start.headers.get('location')!.slice('/v2'.length)
    reset()
    const putBlob = await call(`${uploadPath}?digest=${blobDigest}`, { method: 'PUT', body: blob })
    expect(putBlob.status).toBe(201)
    expect(counts.uploadPuts).toBe(0)
    // One metadata-only CAS closes the observed session before publishing.
    expect(counts.finalizePuts).toBe(1)
    expect(counts.deletes).toBe(1)

    // 2. Manifest PUT (new tag): 1 validation get + 1 core mutate get = 2 packageGets (no post-publish get)
    const manifest = encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_MANIFEST_MEDIA_TYPE,
        config: { mediaType: 'application/vnd.oci.empty.v1+json', digest: cfgDigest, size: cfg.length },
        layers: [{ mediaType: 'application/octet-stream', digest: blobDigest, size: blob.length }],
      }),
    )
    const manifestDigest = await digestOf(manifest)
    reset()
    const putManifest = await call(`/${repo}/manifests/v1`, {
      method: 'PUT',
      headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
      body: manifest,
    })
    expect(putManifest.status).toBe(201)
    expect(counts.packageGets).toBe(2)

    // 3. Manifest HEAD by tag: exactly 1 packageGet (no second download() read) + ETag 304 support
    reset()
    const headTag = await call(`/${repo}/manifests/v1`, { method: 'HEAD' })
    expect(headTag.status).toBe(200)
    expect(headTag.headers.get('docker-content-digest')).toBe(manifestDigest)
    expect(headTag.headers.get('content-length')).toBe(String(manifest.length))
    expect(counts.packageGets).toBe(1)

    const etag = headTag.headers.get('etag')!
    reset()
    const head304 = await call(`/${repo}/manifests/v1`, {
      method: 'HEAD',
      headers: { 'if-none-match': etag },
    })
    expect(head304.status).toBe(304)
    expect(head304.headers.get('docker-content-digest')).toBe(manifestDigest)
    expect(counts.packageGets).toBe(1)

    // 4. Manifest GET by digest: exactly 1 packageGet (direct download without pre-get)
    reset()
    const getDigest = await call(`/${repo}/manifests/${manifestDigest}`)
    expect(getDigest.status).toBe(200)
    expect(getDigest.headers.get('docker-content-digest')).toBe(manifestDigest)
    expect(new Uint8Array(await getDigest.arrayBuffer())).toEqual(manifest)
    expect(counts.packageGets).toBe(1)

    // 5. Re-tag existing manifest: 1 validation get + 1 core tag mutate get = 2 packageGets
    reset()
    const retag = await call(`/${repo}/manifests/v2`, {
      method: 'PUT',
      headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
      body: manifest,
    })
    expect(retag.status).toBe(201)
    expect(counts.packageGets).toBe(2)
  })

  it('returns OCI 416 recovery headers (Location, Range, Docker-Upload-UUID) on offset mismatch and resumes cleanly', async () => {
    const call = testRegistry('oci', handle)
    const repo = 'resume/recover'
    const part1 = encode('first-part-')
    const part2 = encode('second-part')
    const full = new Uint8Array(part1.length + part2.length)
    full.set(part1, 0)
    full.set(part2, part1.length)
    const digest = await digestOf(full)

    const start = await call(`/${repo}/blobs/uploads/`, { method: 'POST' })
    const loc = start.headers.get('location')!
    const uuid = start.headers.get('docker-upload-uuid')!
    const uploadPath = loc.slice('/v2'.length)

    // Upload chunk 1
    expect(
      (
        await call(uploadPath, {
          method: 'PATCH',
          headers: { 'content-range': `0-${part1.length - 1}` },
          body: part1,
        })
      ).status,
    ).toBe(202)

    // Send out-of-order PATCH -> 416 with exact recovery headers
    const badPatch = await call(uploadPath, {
      method: 'PATCH',
      headers: { 'content-range': `99-${99 + part2.length - 1}` },
      body: part2,
    })
    expect(badPatch.status).toBe(416)
    expect(badPatch.headers.get('location')).toBe(loc)
    expect(badPatch.headers.get('range')).toBe(`0-${part1.length - 1}`)
    expect(badPatch.headers.get('docker-upload-uuid')).toBe(uuid)

    // Send out-of-order PUT -> 416 with exact recovery headers
    const badPut = await call(`${uploadPath}?digest=${digest}`, {
      method: 'PUT',
      headers: { 'content-range': `50-${50 + part2.length - 1}` },
      body: part2,
    })
    expect(badPut.status).toBe(416)
    expect(badPut.headers.get('range')).toBe(`0-${part1.length - 1}`)

    // Recover using server-reported Range end + 1
    const serverEnd = Number(badPatch.headers.get('range')!.split('-')[1])
    const resumeStart = serverEnd + 1
    const finish = await call(`${uploadPath}?digest=${digest}`, {
      method: 'PUT',
      headers: { 'content-range': `${resumeStart}-${resumeStart + part2.length - 1}` },
      body: part2,
    })
    expect(finish.status).toBe(201)
    expect(finish.headers.get('docker-content-digest')).toBe(digest)
  })

  it('handles concurrent identical-digest manifest pushes to distinct tags without losing either tag', async () => {
    // Force both first attempts to reach the metadata CAS before either can commit.
    const storage = memoryStore()
    let arrivals = 0
    const barrier = Promise.withResolvers<void>()
    const call = testRegistry('oci', handle, undefined, {
      ...storage,
      async put(key, data, etag) {
        if (
          key.startsWith('packages/') &&
          typeof data === 'string' &&
          data.includes('"manifest"') &&
          arrivals < 2
        ) {
          if (++arrivals === 2) barrier.resolve()
          await barrier.promise
        }
        return storage.put(key, data, etag)
      },
    })
    const repo = 'race/app'
    const cfg = encode('{}')
    const cfgDigest = await digestOf(cfg)
    expect(
      (await call(`/${repo}/blobs/uploads/?digest=${cfgDigest}`, { method: 'POST', body: cfg })).status,
    ).toBe(201)

    const manifest = encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_MANIFEST_MEDIA_TYPE,
        config: { mediaType: 'application/vnd.oci.empty.v1+json', digest: cfgDigest, size: cfg.length },
        layers: [],
      }),
    )
    const [r1, r2] = await Promise.all([
      call(`/${repo}/manifests/tag-a`, {
        method: 'PUT',
        headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
        body: manifest,
      }),
      call(`/${repo}/manifests/tag-b`, {
        method: 'PUT',
        headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
        body: manifest,
      }),
    ])
    expect(r1.status).toBe(201)
    expect(r2.status).toBe(201)

    const tags = await call(`/${repo}/tags/list`)
    expect(await tags.json()).toEqual({ name: repo, tags: ['tag-a', 'tag-b'] })
  })

  it('rejects excessive descriptor annotations', async () => {
    const call = testRegistry('oci', handle)
    const repo = 'limits/ann'
    const cfg = encode('{}')
    const cfgDigest = await digestOf(cfg)
    expect(
      (await call(`/${repo}/blobs/uploads/?digest=${cfgDigest}`, { method: 'POST', body: cfg })).status,
    ).toBe(201)

    const hugeAnnotations: Record<string, string> = {}
    for (let i = 0; i < 260; i++) hugeAnnotations[`k${i}`] = 'v'
    const manifest = encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_MANIFEST_MEDIA_TYPE,
        config: {
          mediaType: 'application/vnd.oci.empty.v1+json',
          digest: cfgDigest,
          size: cfg.length,
          annotations: hugeAnnotations,
        },
        layers: [],
      }),
    )
    const res = await call(`/${repo}/manifests/v1`, {
      method: 'PUT',
      headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
      body: manifest,
    })
    expect(res.status).toBe(400)
  })
})
