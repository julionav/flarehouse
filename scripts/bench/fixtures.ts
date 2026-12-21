import { strToU8, zipSync } from 'fflate'
import { hex } from '../../src/core/http'
import type { Format } from '../../src/contract'
import { buildPublishBody, createPackageTarball, createTarball } from '../../src/protocols/npm/test-utils'

type Upload = { path: string; method: 'POST' | 'PUT'; body: BodyInit; contentType?: string }
export interface Fixture {
  format: Format
  uploads: Upload[]
  metadata: string
  download: string
  artifact: Uint8Array
}
const version = '1.0.0'
const zip = (files: Record<string, Uint8Array>) => new Uint8Array(zipSync(files, { level: 0 }))
const put = (path: string, body: BodyInit, contentType = 'application/octet-stream'): Upload => ({
  path,
  body,
  method: 'PUT',
  contentType,
})
const post = (path: string, body: BodyInit): Upload => ({ path, body, method: 'POST' })

export async function fixture(format: Format, id: string, data: Uint8Array<ArrayBuffer>): Promise<Fixture> {
  const name = 'flarehouse' + id
  const jar = () => zip({ 'test.bin': data })
  switch (format) {
    case 'npm': {
      const pkg = '@bench/' + name
      const artifact = createPackageTarball(pkg, version, [{ name: 'package/test.bin', content: data }])
      const { body } = await buildPublishBody({ name: pkg, version, tarball: artifact })
      const metadata = '/npm/@bench%2f' + name
      return {
        format,
        uploads: [put(metadata, JSON.stringify(body), 'application/json')],
        metadata,
        download: '/npm/@bench/' + name + '/-/' + name + '-' + version + '.tgz',
        artifact,
      }
    }
    case 'cargo': {
      const root = name + '-' + version + '/'
      const artifact = createTarball([
        {
          name: root + 'Cargo.toml',
          content: '[package]\nname = "' + name + '"\nversion = "' + version + '"\n',
        },
        { name: root + 'src/lib.rs', content: 'pub fn run() {}' },
        { name: root + 'data.bin', content: data },
      ])
      const meta = strToU8(
        JSON.stringify({
          name,
          vers: version,
          deps: [],
          features: {},
          authors: ['flarehouse'],
          description: 'Fixture',
        }),
      )
      const body = new Uint8Array(meta.length + artifact.length + 8)
      const view = new DataView(body.buffer)
      view.setUint32(0, meta.length, true)
      body.set(meta, 4)
      view.setUint32(4 + meta.length, artifact.length, true)
      body.set(artifact, 8 + meta.length)
      return {
        format,
        artifact,
        uploads: [put('/cargo/api/v1/crates/new', body)],
        metadata: '/cargo/fl/ar/' + name,
        download: '/cargo/api/v1/crates/' + name + '/' + version + '/download',
      }
    }
    case 'go': {
      const pkg = 'example.invalid/' + name
      const prefix = pkg + '@v' + version + '/'
      const mod = 'module ' + pkg + '\n\ngo 1.19\n'
      const artifact = zip({
        [prefix + 'go.mod']: strToU8(mod),
        [prefix + 'fixture.go']: strToU8('package fixture\n'),
        [prefix + 'data.bin']: data,
      })
      const root = '/go/' + pkg + '/@v/'
      const download = root + 'v' + version + '.zip'
      return {
        format,
        artifact,
        metadata: root + 'list',
        download,
        uploads: [
          put(
            root + 'v' + version + '.info',
            JSON.stringify({ Version: 'v' + version, Time: '2025-10-01T00:00:00Z' }),
          ),
          put(root + 'v' + version + '.mod', mod),
          put(download, artifact),
        ],
      }
    }
    case 'maven': {
      const root = '/maven/example/invalid/' + name + '/'
      const download = root + version + '/' + name + '-' + version + '.jar'
      const artifact = jar()
      const pom =
        '<project><modelVersion>4.0.0</modelVersion><groupId>example.invalid</groupId><artifactId>' +
        name +
        '</artifactId><version>' +
        version +
        '</version></project>'
      return {
        format,
        artifact,
        metadata: root + 'maven-metadata.xml',
        download,
        uploads: [put(download, artifact), put(download.replace(/\.jar$/, '.pom'), pom)],
      }
    }
    case 'pypi': {
      const filename = name + '-' + version + '-py3-none-any.whl'
      const dist = name + '-' + version + '.dist-info/'
      const artifact = zip({
        [name + '/test.bin']: data,
        [name + '/__init__.py']: strToU8(''),
        [dist + 'METADATA']: strToU8('Metadata-Version: 2.1\nName: ' + name + '\nVersion: ' + version + '\n'),
        [dist + 'WHEEL']: strToU8('Wheel-Version: 1.0\nTag: py3-none-any\n'),
        [dist + 'RECORD']: strToU8(''),
      })
      const form = new FormData()
      for (const [k, v] of Object.entries({
        ':action': 'file_upload',
        protocol_version: '1',
        name,
        version,
        filetype: 'bdist_wheel',
        pyversion: 'py3',
        sha256_digest: await hex('SHA-256', artifact),
      }))
        form.set(k, v)
      form.set('content', new File([artifact], filename))
      return {
        format,
        artifact,
        uploads: [post('/pypi/legacy/', form)],
        metadata: '/pypi/simple/' + name + '/',
        download: '/pypi/packages/' + name + '/' + version + '/' + filename,
      }
    }
    case 'nuget': {
      const xml =
        '<package xmlns="http://schemas.microsoft.com/packaging/2013/05/nuspec.xsd"><metadata><id>' +
        name +
        '</id><version>' +
        version +
        '</version><authors>Flarehouse</authors><description>Fixture</description></metadata></package>'
      const artifact = zip({ [name + '.nuspec']: strToU8(xml), 'content/data.bin': data })
      const root = '/nuget/v3-flatcontainer/' + name + '/'
      return {
        format,
        artifact,
        uploads: [put('/nuget/api/v2/package', artifact)],
        metadata: root + 'index.json',
        download: root + version + '/' + name + '.' + version + '.nupkg',
      }
    }
    case 'oci': {
      const root = '/v2/bench/' + name
      const config = strToU8(JSON.stringify({ name }))
      const configId = 'sha256:' + (await hex('SHA-256', config))
      const id = 'sha256:' + (await hex('SHA-256', data))
      const mediaType = 'application/vnd.oci.image.manifest.v1+json'
      const manifest = {
        schemaVersion: 2,
        mediaType,
        config: {
          mediaType: 'application/vnd.oci.image.config.v1+json',
          digest: configId,
          size: config.length,
        },
        layers: [{ mediaType: 'application/octet-stream', digest: id, size: data.length }],
      }
      const metadata = root + '/manifests/latest'
      const path = root + '/blobs/uploads/?digest='
      return {
        format,
        artifact: data,
        metadata,
        download: root + '/blobs/' + id,
        uploads: [
          post(path + configId, config),
          post(path + id, data),
          put(metadata, JSON.stringify(manifest), mediaType),
        ],
      }
    }
    case 'generic': {
      const metadata = '/generic/' + name
      const download = metadata + '/' + version + '/test.bin'
      return { format, artifact: data, metadata, download, uploads: [put(download, data)] }
    }
  }
}
