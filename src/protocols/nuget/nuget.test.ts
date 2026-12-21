import { deflateSync, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { testRegistry } from '../../../tests/harness'
import type { Identity } from '../../core/access'
import { memoryStore } from '../../storage/memory'
import { handle } from './index'
import { compareNuGetVersions, parseNuGetVersion } from './nuspec'

const utf8 = new TextEncoder()

function makeNuspec(opts: {
  id: string
  version: string
  authors?: string
  description?: string
  tags?: string
  dependenciesXml?: string
}): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://schemas.microsoft.com/packaging/2013/05/nuspec.xsd">
  <metadata>
    <id>${opts.id}</id>
    <version>${opts.version}</version>
    <authors>${opts.authors ?? 'Flarehouse Test'}</authors>
    <description>${opts.description ?? 'A test NuGet package'}</description>
    ${opts.tags ? `<tags>${opts.tags}</tags>` : ''}
    ${opts.dependenciesXml ?? ''}
  </metadata>
</package>`
}

function makeNupkg(opts: {
  id: string
  version: string
  nuspecName?: string
  nuspecXml?: string
  extraFiles?: Record<string, Uint8Array>
  authors?: string
  description?: string
  tags?: string
  dependenciesXml?: string
}): Uint8Array<ArrayBuffer> {
  const nuspec = opts.nuspecXml ?? makeNuspec(opts)
  const files: Record<string, Uint8Array> = {
    [opts.nuspecName ?? `${opts.id}.nuspec`]: utf8.encode(nuspec),
    [`lib/net8.0/${opts.id}.dll`]: utf8.encode(`fake-dll-${opts.id}-${opts.version}`),
    ...opts.extraFiles,
  }
  const zipped = zipSync(files, { level: 6 })
  return new Uint8Array(zipped)
}

function multipartBody(
  nupkg: Uint8Array,
  includeFieldName = true,
): { body: Uint8Array<ArrayBuffer>; contentType: string } {
  const boundary = '----FlarehouseNuGetBoundary7MA4YWxkTrZu0gW'
  const disposition = includeFieldName
    ? 'Content-Disposition: form-data; name="package"; filename="package.nupkg"'
    : 'Content-Disposition: form-data; filename="package.nupkg"'
  const head = utf8.encode(
    `--${boundary}\r\n${disposition}\r\nContent-Type: application/octet-stream\r\n\r\n`,
  )
  const tail = utf8.encode(`\r\n--${boundary}--\r\n`)
  const body = new Uint8Array(head.length + nupkg.length + tail.length)
  body.set(head, 0)
  body.set(nupkg, head.length)
  body.set(tail, head.length + nupkg.length)
  return { body, contentType: `multipart/form-data; boundary=${boundary}` }
}

function buildLyingZip(
  entryName: string,
  realPayload: Uint8Array,
  claimedUncompressedSize: number,
): Uint8Array<ArrayBuffer> {
  const nameBytes = utf8.encode(entryName)
  const compressed = deflateSync(realPayload, { level: 9 })

  const lfh = new Uint8Array(30 + nameBytes.length)
  const lfhView = new DataView(lfh.buffer)
  lfhView.setUint32(0, 0x04034b50, true)
  lfhView.setUint16(4, 20, true)
  lfhView.setUint16(8, 8, true)
  lfhView.setUint32(18, compressed.length, true)
  lfhView.setUint32(22, claimedUncompressedSize, true)
  lfhView.setUint16(26, nameBytes.length, true)
  lfh.set(nameBytes, 30)

  const cdOffset = lfh.length + compressed.length
  const cd = new Uint8Array(46 + nameBytes.length)
  const cdView = new DataView(cd.buffer)
  cdView.setUint32(0, 0x02014b50, true)
  cdView.setUint16(4, 20, true)
  cdView.setUint16(6, 20, true)
  cdView.setUint16(10, 8, true)
  cdView.setUint32(20, compressed.length, true)
  cdView.setUint32(24, claimedUncompressedSize, true)
  cdView.setUint16(28, nameBytes.length, true)
  cdView.setUint32(42, 0, true)
  cd.set(nameBytes, 46)

  const eocd = new Uint8Array(22)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(8, 1, true)
  eocdView.setUint16(10, 1, true)
  eocdView.setUint32(12, cd.length, true)
  eocdView.setUint32(16, cdOffset, true)

  const out = new Uint8Array(lfh.length + compressed.length + cd.length + eocd.length)
  out.set(lfh, 0)
  out.set(compressed, lfh.length)
  out.set(cd, cdOffset)
  out.set(eocd, cdOffset + cd.length)
  return out
}

describe('NuGet v3 protocol', () => {
  it('normalizes and orders NuGet SemVer 2.0 versions', () => {
    expect(parseNuGetVersion('1.0').normalizedLower).toBe('1.0.0')
    expect(parseNuGetVersion('01.02.03.0').normalizedLower).toBe('1.2.3')
    expect(parseNuGetVersion('1.2.3.4').normalizedLower).toBe('1.2.3.4')
    expect(parseNuGetVersion('1.2.3-Beta.1+meta.9').normalizedLower).toBe('1.2.3-beta.1')
    expect(compareNuGetVersions('1.0.0-alpha.1', '1.0.0-alpha.2')).toBeLessThan(0)
    expect(compareNuGetVersions('1.0.0-beta.1', '1.0.0')).toBeLessThan(0)
    expect(compareNuGetVersions('1.2.0', '1.10.0')).toBeLessThan(0)
  })

  it('serves NuGet v3 service index with ETag and 304 support', async () => {
    const req = testRegistry('nuget', handle)
    const res = await req('/index.json')
    expect(res.status).toBe(200)
    const etag = res.headers.get('etag')
    expect(etag).toBeTruthy()
    const body = (await res.json()) as { version: string; resources: { '@id': string; '@type': string }[] }
    expect(body.version).toBe('3.0.0')
    expect(body.resources.find((r) => r['@type'] === 'PackageBaseAddress/3.0.0')?.['@id']).toBe(
      'http://127.0.0.1:8787/nuget/v3-flatcontainer/',
    )
    expect(body.resources.find((r) => r['@type'] === 'PackagePublish/2.0.0')?.['@id']).toBe(
      'http://127.0.0.1:8787/nuget/api/v2/package',
    )

    const notModified = await req('/v3/index.json', { headers: { 'if-none-match': etag! } })
    expect(notModified.status).toBe(304)

    const head = await req('/index.json', { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
  })

  it('publishes via multipart (named and unnamed) and raw PUT, serves flat container, registration and search', async () => {
    const req = testRegistry('nuget', handle)

    // 1. Multipart upload with named field
    const pkg100 = makeNupkg({
      id: 'Flarehouse.Sample',
      version: '1.0.0',
      description: 'Core sample library',
      tags: 'flarehouse sample',
    })
    const mp1 = multipartBody(pkg100, true)
    const pub1 = await req('/api/v2/package', {
      method: 'PUT',
      headers: { 'content-type': mp1.contentType },
      body: mp1.body,
    })
    expect(pub1.status).toBe(201)

    // 2. Multipart upload WITHOUT field name (dotnet quirk) + dependency group
    const pkg110 = makeNupkg({
      id: 'Flarehouse.Sample',
      version: '1.1.0-Beta.1+git.abc',
      dependenciesXml: `<dependencies>
        <group targetFramework="net8.0">
          <dependency id="Flarehouse.Core" version="2.0.0" />
        </group>
      </dependencies>`,
    })
    const mp2 = multipartBody(pkg110, false)
    const pub2 = await req('/api/v2/package', {
      method: 'PUT',
      headers: { 'content-type': mp2.contentType },
      body: mp2.body,
    })
    expect(pub2.status).toBe(201)

    // 3. Raw binary PUT to /
    const pkg200 = makeNupkg({ id: 'Flarehouse.Sample', version: '2.0' })
    const pub3 = await req('/', {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: pkg200,
    })
    expect(pub3.status).toBe(201)

    // Duplicate version rejected with 409
    const dup = await req('/api/v2/package', {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: pkg100,
    })
    expect(dup.status).toBe(409)

    // Flat container versions
    const versionsRes = await req('/v3-flatcontainer/flarehouse.sample/index.json')
    expect(versionsRes.status).toBe(200)
    expect(await versionsRes.json()).toEqual({ versions: ['1.0.0', '1.1.0-beta.1', '2.0.0'] })

    // Flat container nupkg & nuspec downloads
    const dlNupkg = await req('/v3-flatcontainer/flarehouse.sample/1.0.0/flarehouse.sample.1.0.0.nupkg')
    expect(dlNupkg.status).toBe(200)
    expect(new Uint8Array(await dlNupkg.arrayBuffer())).toEqual(pkg100)

    const dlNuspec = await req('/v3-flatcontainer/flarehouse.sample/2.0.0/flarehouse.sample.nuspec')
    expect(dlNuspec.status).toBe(200)
    expect(await dlNuspec.text()).toContain('<id>Flarehouse.Sample</id>')

    // Registration index & leaf
    const regIndex = await req('/v3/registration/flarehouse.sample/index.json')
    expect(regIndex.status).toBe(200)
    const regData = (await regIndex.json()) as {
      count: number
      items: {
        lower: string
        upper: string
        count: number
        items: { catalogEntry: Record<string, unknown> }[]
      }[]
    }
    expect(regData.count).toBe(1)
    expect(regData.items[0].lower).toBe('1.0.0')
    expect(regData.items[0].upper).toBe('2.0.0')
    expect(regData.items[0].items[1].catalogEntry.dependencyGroups).toEqual([
      { targetFramework: 'net8.0', dependencies: [{ id: 'Flarehouse.Core', range: '[2.0.0, )' }] },
    ])

    const regLeaf = await req('/v3/registration/flarehouse.sample/1.1.0-beta.1.json')
    expect(regLeaf.status).toBe(200)
    const leafData = (await regLeaf.json()) as { listed: boolean; catalogEntry: { version: string } }
    expect(leafData.listed).toBe(true)
    expect(leafData.catalogEntry.version).toBe('1.1.0-Beta.1')

    // Search excludes prerelease by default
    const searchStable = await req('/query?q=sample')
    expect(searchStable.status).toBe(200)
    const stableBody = (await searchStable.json()) as {
      totalHits: number
      data: { id: string; version: string; versions: { version: string }[] }[]
    }
    expect(stableBody.totalHits).toBe(1)
    expect(stableBody.data[0].versions.map((v) => v.version)).toEqual(['1.0.0', '2.0.0'])

    const searchPre = await req('/query?q=sample&prerelease=true')
    const preBody = (await searchPre.json()) as {
      data: { versions: { version: string }[] }[]
    }
    expect(preBody.data[0].versions.map((v) => v.version)).toEqual(['1.0.0', '1.1.0-Beta.1', '2.0.0'])
  })

  it('supports unlist and relist while keeping flat container downloads immutable', async () => {
    const req = testRegistry('nuget', handle)
    const pkg = makeNupkg({ id: 'Flarehouse.Unlistable', version: '1.0.0' })
    expect((await req('/api/v2/package', { method: 'PUT', body: pkg })).status).toBe(201)

    const del = await req('/api/v2/package/Flarehouse.Unlistable/1.0.0', { method: 'DELETE' })
    expect(del.status).toBe(204)

    const leaf = (await (await req('/v3/registration/flarehouse.unlistable/1.0.0.json')).json()) as {
      listed: boolean
    }
    expect(leaf.listed).toBe(false)

    const searchAfterUnlist = (await (await req('/query?q=unlistable')).json()) as { totalHits: number }
    expect(searchAfterUnlist.totalHits).toBe(0)

    // Still downloadable by exact version in flat container
    const dl = await req('/v3-flatcontainer/flarehouse.unlistable/1.0.0/flarehouse.unlistable.1.0.0.nupkg')
    expect(dl.status).toBe(200)

    // Relist
    const relist = await req('/api/v2/package/Flarehouse.Unlistable/1.0.0', { method: 'POST' })
    expect(relist.status).toBe(200)
    const searchAfterRelist = (await (await req('/query?q=unlistable')).json()) as { totalHits: number }
    expect(searchAfterRelist.totalHits).toBe(1)
  })

  it('rejects archive bombs, lying zip headers, zip slip, and XXE/DTD payloads', async () => {
    const req = testRegistry('nuget', handle)

    // 1. High compression ratio bomb (2 MiB of zeroes)
    const zeroes = new Uint8Array(2 * 1024 * 1024)
    const ratioBomb = makeNupkg({
      id: 'Bomb.Ratio',
      version: '1.0.0',
      extraFiles: { 'content/zeroes.bin': zeroes },
    })
    const resRatio = await req('/api/v2/package', { method: 'PUT', body: ratioBomb })
    expect(resRatio.status).toBe(413)

    // 2. Lying central directory (claims 100 bytes, actually inflates to 600 KiB > 512 KiB nuspec cap)
    const bigXml = new Uint8Array(600 * 1024).fill(0x41)
    const lyingZip = buildLyingZip('lying.nuspec', bigXml, 100)
    const resLying = await req('/api/v2/package', { method: 'PUT', body: lyingZip })
    expect(resLying.status).toBe(413)

    // 3. Zip slip entry
    const slip = makeNupkg({
      id: 'Evil.Slip',
      version: '1.0.0',
      extraFiles: { '../escape.txt': utf8.encode('nope') },
    })
    expect((await req('/api/v2/package', { method: 'PUT', body: slip })).status).toBe(400)

    // 4. XXE / DOCTYPE in nuspec
    const xxeXml = `<?xml version="1.0"?>
<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
<package><metadata><id>Evil.Xxe</id><version>1.0.0</version><description>&xxe;</description></metadata></package>`
    const xxePkg = makeNupkg({ id: 'Evil.Xxe', version: '1.0.0', nuspecXml: xxeXml })
    expect((await req('/api/v2/package', { method: 'PUT', body: xxePkg })).status).toBe(400)

    // 5. Billion laughs / unknown entity
    const customEntityXml = `<?xml version="1.0"?>
<package><metadata><id>Evil.Ent</id><version>1.0.0</version><description>&lol;</description></metadata></package>`
    const entPkg = makeNupkg({ id: 'Evil.Ent', version: '1.0.0', nuspecXml: customEntityXml })
    expect((await req('/api/v2/package', { method: 'PUT', body: entPkg })).status).toBe(400)

    // 6. Mismatched nuspec filename
    const mismatchPkg = makeNupkg({ id: 'Real.Id', version: '1.0.0', nuspecName: 'Other.Id.nuspec' })
    expect((await req('/api/v2/package', { method: 'PUT', body: mismatchPkg })).status).toBe(400)

    // 7. Reserved names & path traversal in URLs
    expect((await req('/v3-flatcontainer/__proto__/index.json')).status).toBe(400)
    expect((await req('/v3-flatcontainer/constructor/index.json')).status).toBe(400)
    expect((await req('/v3-flatcontainer/..%2fsecret/index.json')).status).toBe(400)
  })

  it('enforces scoped package permissions on publish, read, search and unlist', async () => {
    const store = memoryStore()
    const publisher: Identity = {
      id: 'tok_pub',
      owner: false,
      grants: [{ format: 'nuget', pattern: 'allowed.pkg', actions: ['publish'] }],
    }
    const reader: Identity = {
      id: 'tok_read',
      owner: false,
      grants: [{ format: 'nuget', pattern: 'allowed.pkg', actions: ['read'] }],
    }

    const pubReq = testRegistry('nuget', handle, publisher, store)
    const readReq = testRegistry('nuget', handle, reader, store)

    // Publish-only token can read service index and publish allowed.pkg
    expect((await pubReq('/index.json')).status).toBe(200)
    const allowedPkg = makeNupkg({ id: 'Allowed.Pkg', version: '1.0.0' })
    expect((await pubReq('/api/v2/package', { method: 'PUT', body: allowedPkg })).status).toBe(201)

    // Denied publishing other package, reading, or unlisting
    const deniedPkg = makeNupkg({ id: 'Denied.Pkg', version: '1.0.0' })
    expect((await pubReq('/api/v2/package', { method: 'PUT', body: deniedPkg })).status).toBe(403)
    expect((await pubReq('/v3-flatcontainer/allowed.pkg/index.json')).status).toBe(403)
    expect((await pubReq('/api/v2/package/allowed.pkg/1.0.0', { method: 'DELETE' })).status).toBe(403)

    // Reader can read allowed.pkg, cannot publish or read denied.pkg
    expect((await readReq('/v3-flatcontainer/allowed.pkg/index.json')).status).toBe(200)
    expect((await readReq('/v3-flatcontainer/denied.pkg/index.json')).status).toBe(403)
    expect((await readReq('/api/v2/package', { method: 'PUT', body: allowedPkg })).status).toBe(403)
  })

  it('supports SearchAutocompleteService, cached service index, attribute cap, and multi-version sorting', async () => {
    const req = testRegistry('nuget', handle)

    const idxRes = await req('/index.json')
    const idx = (await idxRes.json()) as { resources: { '@id': string; '@type': string }[] }
    expect(idx.resources.find((r) => r['@type'] === 'SearchAutocompleteService/3.5.0')?.['@id']).toBe(
      'http://127.0.0.1:8787/nuget/autocomplete',
    )

    const versions = ['1.10.0', '1.2.0', '1.0.0-beta.10', '1.0.0-beta.2', '1.0.0-alpha.1', '1.0.0', '1.0.0.1']
    for (const v of versions) {
      const pkg = makeNupkg({ id: 'Flarehouse.Sorted', version: v })
      expect((await req('/api/v2/package', { method: 'PUT', body: pkg })).status).toBe(201)
    }

    const flat = (await (await req('/v3-flatcontainer/flarehouse.sorted/index.json')).json()) as {
      versions: string[]
    }
    expect(flat.versions).toEqual([
      '1.0.0-alpha.1',
      '1.0.0-beta.2',
      '1.0.0-beta.10',
      '1.0.0',
      '1.0.0.1',
      '1.2.0',
      '1.10.0',
    ])

    // Autocomplete package IDs
    const autoIds = (await (await req('/autocomplete?q=sorted')).json()) as {
      totalHits: number
      data: string[]
    }
    expect(autoIds).toEqual({ totalHits: 1, data: ['Flarehouse.Sorted'] })

    // Autocomplete versions (stable vs prerelease)
    const autoStable = (await (await req('/autocomplete?id=Flarehouse.Sorted')).json()) as {
      totalHits: number
      data: string[]
    }
    expect(autoStable.data).toEqual(['1.0.0', '1.0.0.1', '1.2.0', '1.10.0'])

    const autoPre = (await (await req('/autocomplete?id=Flarehouse.Sorted&prerelease=true')).json()) as {
      data: string[]
    }
    expect(autoPre.data).toHaveLength(7)

    // Attribute flood rejected (>64 attributes on one XML element)
    const manyAttrs = Array.from({ length: 70 }, (_, i) => `a${i}="x"`).join(' ')
    const attrBombXml = `<?xml version="1.0"?><package ${manyAttrs}><metadata><id>Evil.Attr</id><version>1.0.0</version></metadata></package>`
    const attrBomb = makeNupkg({ id: 'Evil.Attr', version: '1.0.0', nuspecXml: attrBombXml })
    expect((await req('/api/v2/package', { method: 'PUT', body: attrBomb })).status).toBe(400)
  })
})
