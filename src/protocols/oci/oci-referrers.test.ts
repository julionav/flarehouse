import { describe, expect, it } from 'vitest'
import { hex } from '../../core/http.ts'
import { testRegistry } from '../../../tests/harness.ts'
import { handle } from './index.ts'
import { OCI_INDEX_MEDIA_TYPE, OCI_MANIFEST_MEDIA_TYPE } from './manifest.ts'

const encode = (text: string) => new TextEncoder().encode(text)
const sha256Digest = async (bytes: Uint8Array) => `sha256:${await hex('SHA-256', bytes)}`

async function uploadBlob(
  call: ReturnType<typeof testRegistry>,
  repo: string,
  bytes: Uint8Array,
): Promise<string> {
  const digest = await sha256Digest(bytes)
  const res = await call(`/${repo}/blobs/uploads/?digest=${digest}`, {
    method: 'POST',
    body: bytes as BodyInit,
  })
  expect(res.status).toBe(201)
  return digest
}

describe('OCI 1.1 Referrers API', () => {
  it('lists referrers by subject digest and filters by artifactType', async () => {
    const call = testRegistry('oci', handle)
    const repo = 'org/signed'
    const cfg = encode('{}')
    const sig = encode('signature-bytes')
    const sbom = encode('sbom-bytes')
    const cfgDigest = await uploadBlob(call, repo, cfg)
    const sigDigest = await uploadBlob(call, repo, sig)
    const sbomDigest = await uploadBlob(call, repo, sbom)

    const baseManifest = encode(
      JSON.stringify({
        schemaVersion: 2,
        config: { mediaType: 'application/vnd.oci.empty.v1+json', digest: cfgDigest, size: cfg.length },
        layers: [],
      }),
    )
    const baseDigest = await sha256Digest(baseManifest)
    expect(
      (
        await call(`/${repo}/manifests/v1`, {
          method: 'PUT',
          headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
          body: baseManifest,
        })
      ).status,
    ).toBe(201)

    const sigManifest = encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_MANIFEST_MEDIA_TYPE,
        artifactType: 'application/vnd.example.signature',
        config: { mediaType: 'application/vnd.oci.empty.v1+json', digest: cfgDigest, size: cfg.length },
        layers: [{ mediaType: 'application/octet-stream', digest: sigDigest, size: sig.length }],
        subject: {
          mediaType: OCI_MANIFEST_MEDIA_TYPE,
          digest: baseDigest,
          size: baseManifest.length,
        },
        annotations: { signer: 'test' },
      }),
    )
    const sigManifestDigest = await sha256Digest(sigManifest)
    const sigPut = await call(`/${repo}/manifests/${sigManifestDigest}`, {
      method: 'PUT',
      headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
      body: sigManifest,
    })
    expect(sigPut.status).toBe(201)
    expect(sigPut.headers.get('oci-subject')).toBe(baseDigest)

    const sbomManifest = encode(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_MANIFEST_MEDIA_TYPE,
        artifactType: 'application/vnd.example.sbom',
        config: { mediaType: 'application/vnd.oci.empty.v1+json', digest: cfgDigest, size: cfg.length },
        layers: [{ mediaType: 'application/octet-stream', digest: sbomDigest, size: sbom.length }],
        subject: {
          mediaType: OCI_MANIFEST_MEDIA_TYPE,
          digest: baseDigest,
          size: baseManifest.length,
        },
      }),
    )
    const sbomManifestDigest = await sha256Digest(sbomManifest)
    expect(
      (
        await call(`/${repo}/manifests/${sbomManifestDigest}`, {
          method: 'PUT',
          headers: { 'content-type': OCI_MANIFEST_MEDIA_TYPE },
          body: sbomManifest,
        })
      ).status,
    ).toBe(201)

    const allReferrers = await call(`/${repo}/referrers/${baseDigest}`)
    expect(allReferrers.status).toBe(200)
    expect(allReferrers.headers.get('content-type')).toBe(OCI_INDEX_MEDIA_TYPE)
    const allBody = (await allReferrers.json()) as { manifests: { digest: string }[] }
    expect(allBody.manifests.map((m) => m.digest)).toEqual([sigManifestDigest, sbomManifestDigest].sort())

    const headReferrers = await call(`/${repo}/referrers/${baseDigest}`, { method: 'HEAD' })
    expect(headReferrers.status).toBe(200)
    expect(Number(headReferrers.headers.get('content-length'))).toBeGreaterThan(0)
    expect(await headReferrers.text()).toBe('')

    const filtered = await call(
      `/${repo}/referrers/${baseDigest}?artifactType=application%2Fvnd.example.signature`,
    )
    expect(filtered.status).toBe(200)
    expect(filtered.headers.get('oci-filters-applied')).toBe('artifactType')
    const filteredBody = (await filtered.json()) as { manifests: { digest: string }[] }
    expect(filteredBody.manifests.map((m) => m.digest)).toEqual([sigManifestDigest])

    // Unknown subject returns empty OCI index (200)
    const emptyRes = await call(`/${repo}/referrers/${cfgDigest}`)
    expect(emptyRes.status).toBe(200)
    expect(((await emptyRes.json()) as { manifests: unknown[] }).manifests).toEqual([])
  })
})
