import { createHash } from 'node:crypto'
import { zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { testRegistry } from '../../../tests/harness'
import type { Identity } from '../../core/access'
import { hex } from '../../core/http'
import { memoryStore } from '../../storage/memory'
import { handle } from './index'
import { md5Hex } from './md5'

const utf8 = new TextEncoder()

function makePom(opts: {
  groupId?: string
  artifactId: string
  version?: string
  parentGroupId?: string
  parentArtifactId?: string
  parentVersion?: string
  dependenciesXml?: string
}): Uint8Array<ArrayBuffer> {
  const parentXml = opts.parentGroupId
    ? `<parent>
    <groupId>${opts.parentGroupId}</groupId>
    <artifactId>${opts.parentArtifactId ?? 'parent-pom'}</artifactId>
    <version>${opts.parentVersion ?? '1.0.0'}</version>
  </parent>`
    : ''
  return new Uint8Array(
    utf8.encode(`<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  ${parentXml}
  ${opts.groupId ? `<groupId>${opts.groupId}</groupId>` : ''}
  <artifactId>${opts.artifactId}</artifactId>
  ${opts.version ? `<version>${opts.version}</version>` : ''}
  <packaging>jar</packaging>
  ${opts.dependenciesXml ?? ''}
</project>`),
  )
}

function makeJar(extraFiles: Record<string, Uint8Array> = {}): Uint8Array<ArrayBuffer> {
  const zipped = zipSync(
    {
      'META-INF/MANIFEST.MF': utf8.encode('Manifest-Version: 1.0\r\nCreated-By: Flarehouse Test\r\n'),
      'com/example/Hello.class': new Uint8Array([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41]),
      ...extraFiles,
    },
    { level: 6 },
  )
  return new Uint8Array(zipped)
}

describe('Maven MD5 RFC 1321', () => {
  it('matches official RFC 1321 test vectors', () => {
    expect(md5Hex(utf8.encode(''))).toBe('d41d8cd98f00b204e9800998ecf8427e')
    expect(md5Hex(utf8.encode('a'))).toBe('0cc175b9c0f1b6a831c399e269772661')
    expect(md5Hex(utf8.encode('abc'))).toBe('900150983cd24fb0d6963f7d28e17f72')
    expect(md5Hex(utf8.encode('message digest'))).toBe('f96b697d7cb7938d525a2f31aaf161d0')
    expect(md5Hex(utf8.encode('abcdefghijklmnopqrstuvwxyz'))).toBe('c3fcd3d76192e4007dfb496cca67e13b')
    expect(md5Hex(utf8.encode('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'))).toBe(
      'd174ab98d277d9f5a5611c2c9f419d9f',
    )
    expect(md5Hex(utf8.encode('1234567890'.repeat(8)))).toBe('57edf4a22be3c955ac49da2e2107b67a')
  })

  it('matches Node crypto MD5 across block boundaries and non-zero subarray offsets', () => {
    const lengths = [0, 1, 54, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 4097]
    for (const len of lengths) {
      const backing = new Uint8Array(len + 13)
      for (let i = 0; i < backing.length; i++) backing[i] = (i * 73 + 19) & 0xff
      const slice = backing.subarray(7, 7 + len)
      const expected = createHash('md5').update(slice).digest('hex')
      expect(md5Hex(slice)).toBe(expected)
    }
  })
})

describe('Maven release repository protocol', () => {
  it('supports full deploy, checksums, metadata generation, and artifact downloads', async () => {
    const req = testRegistry('maven', handle)
    const jar = makeJar()
    const pom = makePom({
      groupId: 'com.example.demo',
      artifactId: 'core-lib',
      version: '1.0.0',
    })
    const jarSha1 = await hex('SHA-1', jar)
    const jarMd5 = md5Hex(jar)
    const jarSha256 = await hex('SHA-256', jar)
    const jarSha512 = await hex('SHA-512', jar)
    const pomSha1 = await hex('SHA-1', pom)

    // Deploy JAR + checksums
    expect(
      (await req('/com/example/demo/core-lib/1.0.0/core-lib-1.0.0.jar', { method: 'PUT', body: jar })).status,
    ).toBe(201)
    expect(
      (
        await req('/com/example/demo/core-lib/1.0.0/core-lib-1.0.0.jar.sha1', {
          method: 'PUT',
          body: jarSha1,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await req('/com/example/demo/core-lib/1.0.0/core-lib-1.0.0.jar.md5', {
          method: 'PUT',
          body: `${jarMd5}  core-lib-1.0.0.jar\n`,
        })
      ).status,
    ).toBe(200)

    // Deploy POM + checksum + sources classifier
    expect(
      (await req('/com/example/demo/core-lib/1.0.0/core-lib-1.0.0.pom', { method: 'PUT', body: pom })).status,
    ).toBe(201)
    expect(
      (
        await req('/com/example/demo/core-lib/1.0.0/core-lib-1.0.0.pom.sha1', {
          method: 'PUT',
          body: pomSha1,
        })
      ).status,
    ).toBe(200)
    const sourcesJar = makeJar({ 'com/example/Hello.java': utf8.encode('class Hello {}') })
    expect(
      (
        await req('/com/example/demo/core-lib/1.0.0/core-lib-1.0.0-sources.jar', {
          method: 'PUT',
          body: sourcesJar,
        })
      ).status,
    ).toBe(201)

    // Client metadata PUT (as sent by mvn deploy)
    const clientMeta = `<?xml version="1.0" encoding="UTF-8"?><metadata><groupId>com.example.demo</groupId><artifactId>core-lib</artifactId></metadata>`
    expect(
      (await req('/com/example/demo/core-lib/maven-metadata.xml', { method: 'PUT', body: clientMeta }))
        .status,
    ).toBe(200)
    expect(
      (
        await req('/com/example/demo/core-lib/maven-metadata.xml.sha1', {
          method: 'PUT',
          body: await hex('SHA-1', utf8.encode(clientMeta)),
        })
      ).status,
    ).toBe(200)

    // GET JAR & POM & all 4 checksums + HEAD
    const dlJar = await req('/com/example/demo/core-lib/1.0.0/core-lib-1.0.0.jar')
    expect(dlJar.status).toBe(200)
    expect(new Uint8Array(await dlJar.arrayBuffer())).toEqual(jar)

    const headSha1 = await req('/com/example/demo/core-lib/1.0.0/core-lib-1.0.0.jar.sha1', { method: 'HEAD' })
    expect(headSha1.status).toBe(200)
    expect(await headSha1.text()).toBe('')

    expect(await (await req('/com/example/demo/core-lib/1.0.0/core-lib-1.0.0.jar.md5')).text()).toBe(jarMd5)
    expect(await (await req('/com/example/demo/core-lib/1.0.0/core-lib-1.0.0.jar.sha1')).text()).toBe(jarSha1)
    expect(await (await req('/com/example/demo/core-lib/1.0.0/core-lib-1.0.0.jar.sha256')).text()).toBe(
      jarSha256,
    )
    expect(await (await req('/com/example/demo/core-lib/1.0.0/core-lib-1.0.0.jar.sha512')).text()).toBe(
      jarSha512,
    )

    // Deploy additional versions to verify ordering in maven-metadata.xml
    const pom2 = makePom({ groupId: 'com.example.demo', artifactId: 'core-lib', version: '1.10.0' })
    const pomPre = makePom({ groupId: 'com.example.demo', artifactId: 'core-lib', version: '2.0.0-RC1' })
    expect(
      (await req('/com/example/demo/core-lib/1.10.0/core-lib-1.10.0.pom', { method: 'PUT', body: pom2 }))
        .status,
    ).toBe(201)
    expect(
      (
        await req('/com/example/demo/core-lib/2.0.0-RC1/core-lib-2.0.0-RC1.pom', {
          method: 'PUT',
          body: pomPre,
        })
      ).status,
    ).toBe(201)

    const metaRes = await req('/com/example/demo/core-lib/maven-metadata.xml')
    expect(metaRes.status).toBe(200)
    const metaEtag = metaRes.headers.get('etag')
    expect(metaEtag).toBeTruthy()
    const metaXml = await metaRes.text()
    expect(metaXml).toContain('<groupId>com.example.demo</groupId>')
    expect(metaXml).toContain('<artifactId>core-lib</artifactId>')
    expect(metaXml).toContain('<latest>2.0.0-RC1</latest>')
    expect(metaXml).toContain('<release>1.10.0</release>')
    const v1Idx = metaXml.indexOf('<version>1.0.0</version>')
    const v10Idx = metaXml.indexOf('<version>1.10.0</version>')
    const vPreIdx = metaXml.indexOf('<version>2.0.0-RC1</version>')
    expect(v1Idx).toBeGreaterThan(0)
    expect(v1Idx).toBeLessThan(v10Idx)
    expect(v10Idx).toBeLessThan(vPreIdx)

    // Metadata checksum matches generated XML exactly
    const metaSha1 = await (await req('/com/example/demo/core-lib/maven-metadata.xml.sha1')).text()
    expect(metaSha1).toBe(await hex('SHA-1', utf8.encode(metaXml)))

    // Metadata 304 Not Modified
    const meta304 = await req('/com/example/demo/core-lib/maven-metadata.xml', {
      headers: { 'if-none-match': metaEtag! },
    })
    expect(meta304.status).toBe(304)
  })

  it('enforces immutability, checksum verification, parent POM inheritance, and rejects SNAPSHOTs', async () => {
    const req = testRegistry('maven', handle)
    const jar = makeJar()

    // Reject SNAPSHOT versions
    expect(
      (
        await req('/com/example/app/1.0.0-SNAPSHOT/app-1.0.0-SNAPSHOT.jar', {
          method: 'PUT',
          body: jar,
        })
      ).status,
    ).toBe(400)

    // Checksum before base artifact fails with 404
    expect(
      (
        await req('/com/example/app/1.0.0/app-1.0.0.jar.sha1', {
          method: 'PUT',
          body: '0'.repeat(40),
        })
      ).status,
    ).toBe(404)

    // Upload artifact
    expect((await req('/com/example/app/1.0.0/app-1.0.0.jar', { method: 'PUT', body: jar })).status).toBe(201)

    // Re-uploading same artifact fails with 409 (immutable)
    expect((await req('/com/example/app/1.0.0/app-1.0.0.jar', { method: 'PUT', body: jar })).status).toBe(409)

    // Mismatched checksum fails with 400
    expect(
      (
        await req('/com/example/app/1.0.0/app-1.0.0.jar.sha1', {
          method: 'PUT',
          body: 'f'.repeat(40),
        })
      ).status,
    ).toBe(400)

    // Malformed checksum fails with 400
    expect(
      (
        await req('/com/example/app/1.0.0/app-1.0.0.jar.md5', {
          method: 'PUT',
          body: 'not-hex',
        })
      ).status,
    ).toBe(400)

    // Parent POM inheritance (groupId and version inherited from <parent>)
    const childPom = makePom({
      artifactId: 'app',
      parentGroupId: 'com.example',
      parentVersion: '1.0.0',
    })
    expect(
      (await req('/com/example/app/1.0.0/app-1.0.0.pom', { method: 'PUT', body: childPom })).status,
    ).toBe(201)

    // Mismatched POM coordinates rejected
    const badPom = makePom({ groupId: 'org.wrong', artifactId: 'app', version: '1.0.0' })
    expect((await req('/com/example/app/2.0.0/app-2.0.0.pom', { method: 'PUT', body: badPom })).status).toBe(
      400,
    )
  })

  it('rejects XXE, JAR zip bombs, zip slip, path traversal, and invalid filenames', async () => {
    const req = testRegistry('maven', handle)

    // XXE in POM
    const xxePom = utf8.encode(`<?xml version="1.0"?>
<!DOCTYPE project [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
<project><groupId>com.evil</groupId><artifactId>xxe</artifactId><version>1.0.0</version><name>&xxe;</name></project>`)
    expect((await req('/com/evil/xxe/1.0.0/xxe-1.0.0.pom', { method: 'PUT', body: xxePom })).status).toBe(400)

    // XXE in uploaded maven-metadata.xml
    const xxeMeta = utf8.encode(`<?xml version="1.0"?>
<!DOCTYPE metadata [<!ENTITY xxe SYSTEM "http://127.0.0.1/">]>
<metadata><groupId>com.evil</groupId><artifactId>xxe</artifactId></metadata>`)
    expect((await req('/com/evil/xxe/maven-metadata.xml', { method: 'PUT', body: xxeMeta })).status).toBe(400)

    // High-ratio JAR zip bomb
    const bombJar = makeJar({ 'zeroes.bin': new Uint8Array(2 * 1024 * 1024) })
    expect((await req('/com/evil/bomb/1.0.0/bomb-1.0.0.jar', { method: 'PUT', body: bombJar })).status).toBe(
      413,
    )

    // JAR zip slip
    const slipJar = makeJar({ '../../evil.class': utf8.encode('nope') })
    expect((await req('/com/evil/slip/1.0.0/slip-1.0.0.jar', { method: 'PUT', body: slipJar })).status).toBe(
      400,
    )

    // Non-ZIP garbage uploaded as .jar
    expect(
      (await req('/com/evil/bad/1.0.0/bad-1.0.0.jar', { method: 'PUT', body: 'not a zip' })).status,
    ).toBe(400)

    // Path traversal, reserved names, filename mismatch, nested checksums
    expect((await req('/com/evil/..%2fetc/1.0.0/bad-1.0.0.jar')).status).toBe(400)
    expect((await req('/com/__proto__/lib/1.0.0/lib-1.0.0.jar')).status).toBe(400)
    expect((await req('/com/example/constructor/1.0.0/constructor-1.0.0.jar')).status).toBe(400)
    expect(
      (await req('/com/example/lib/1.0.0/other-1.0.0.jar', { method: 'PUT', body: makeJar() })).status,
    ).toBe(400)
    expect((await req('/com/example/lib/1.0.0/lib-1.0.0.jar.sha1.md5')).status).toBe(400)
  })

  it('enforces group-scoped grants and supports publish-only tokens safely', async () => {
    const store = memoryStore()
    const publisher: Identity = {
      id: 'tok_mvn_pub',
      owner: false,
      grants: [{ format: 'maven', pattern: 'com.acme/*', actions: ['publish'] }],
    }
    const reader: Identity = {
      id: 'tok_mvn_read',
      owner: false,
      grants: [{ format: 'maven', pattern: 'com.acme/*', actions: ['read'] }],
    }

    const pubReq = testRegistry('maven', handle, publisher, store)
    const readReq = testRegistry('maven', handle, reader, store)
    const jar = makeJar()
    const realSha1 = await hex('SHA-1', jar)

    // Publish-only token can deploy to com.acme/*
    expect(
      (await pubReq('/com/acme/widget/1.0.0/widget-1.0.0.jar', { method: 'PUT', body: jar })).status,
    ).toBe(201)
    // Even if publish-only token sends wrong sha1, server-computed sha1 sidecar is NOT overwritten
    expect(
      (
        await pubReq('/com/acme/widget/1.0.0/widget-1.0.0.jar.sha1', {
          method: 'PUT',
          body: '0'.repeat(40),
        })
      ).status,
    ).toBe(200)

    // Publish-only token denied on other group and denied on reads
    expect(
      (await pubReq('/org/other/widget/1.0.0/widget-1.0.0.jar', { method: 'PUT', body: jar })).status,
    ).toBe(403)
    expect((await pubReq('/com/acme/widget/1.0.0/widget-1.0.0.jar')).status).toBe(403)

    // Reader gets authentic server-computed sha1 and cannot publish or read org.other
    expect(await (await readReq('/com/acme/widget/1.0.0/widget-1.0.0.jar.sha1')).text()).toBe(realSha1)
    expect((await readReq('/org/other/widget/1.0.0/widget-1.0.0.jar')).status).toBe(403)
    expect(
      (await readReq('/com/acme/widget/2.0.0/widget-2.0.0.jar', { method: 'PUT', body: jar })).status,
    ).toBe(403)
  })

  it('supports BSD checksum formats, Gradle .module validation, and XML attribute cap', async () => {
    const req = testRegistry('maven', handle)
    const jar = makeJar()
    const jarSha1 = await hex('SHA-1', jar)

    expect((await req('/com/example/ext/1.0.0/ext-1.0.0.jar', { method: 'PUT', body: jar })).status).toBe(201)
    expect(
      (
        await req('/com/example/ext/1.0.0/ext-1.0.0.jar.sha1', {
          method: 'PUT',
          body: `SHA1 (ext-1.0.0.jar) = ${jarSha1.toUpperCase()}\n`,
        })
      ).status,
    ).toBe(200)

    const modJson = JSON.stringify({
      formatVersion: '1.1',
      component: { group: 'com.example', module: 'ext', version: '1.0.0' },
    })
    expect(
      (await req('/com/example/ext/1.0.0/ext-1.0.0.module', { method: 'PUT', body: modJson })).status,
    ).toBe(201)
    expect(
      (await req('/com/example/ext/1.0.0/ext-1.0.0-bad.module', { method: 'PUT', body: '{not-json' })).status,
    ).toBe(400)

    const manyAttrs = Array.from({ length: 70 }, (_, i) => `a${i}="x"`).join(' ')
    const attrBombPom = utf8.encode(
      `<?xml version="1.0"?><project ${manyAttrs}><groupId>com.example</groupId><artifactId>ext</artifactId><version>2.0.0</version></project>`,
    )
    expect(
      (await req('/com/example/ext/2.0.0/ext-2.0.0.pom', { method: 'PUT', body: attrBombPom })).status,
    ).toBe(400)
  })
})
