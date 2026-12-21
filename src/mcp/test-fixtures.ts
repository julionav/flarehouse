import { HttpError } from '../contract.ts'
import type { Action, Format, Grant, PackageInfo, Registry, Release } from '../contract.ts'
import { digestHex } from './integrity.ts'
import type { RegistryProvider } from './types.ts'

interface StoredFile {
  name: string
  contentType: string
  data: Uint8Array
  sha256Override?: string
}

interface SeedRelease {
  version: string
  createdAt: string
  publisher: string
  metadata: Record<string, unknown>
  yanked?: boolean
  files: StoredFile[]
}

interface SeedPackage {
  format: Format
  name: string
  updatedAt: string
  tags: Record<string, string>
  releases: SeedRelease[]
}

const FORMAT_MOUNTS: Record<Format, string> = {
  npm: '/npm',
  cargo: '/cargo',
  pypi: '/pypi',
  oci: '/v2',
  maven: '/maven',
  nuget: '/nuget',
  go: '/go',
  generic: '/generic',
}

function enc(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function fakeGzipBytes(seed: string): Uint8Array {
  const payload = enc(seed)
  const out = new Uint8Array(payload.length + 6)
  out[0] = 0x1f
  out[1] = 0x8b
  out[2] = 0x08
  out[3] = 0x00
  out[4] = 0x00
  out[5] = 0x00
  out.set(payload, 6)
  return out
}

export function grantAllows(grants: readonly Grant[], format: Format, action: Action, name: string): boolean {
  for (const grant of grants) {
    if (grant.format !== '*' && grant.format !== format) continue
    if (!grant.actions.includes(action)) continue
    if (grant.pattern === '*') return true
    if (grant.pattern === name) return true
    if (grant.pattern.endsWith('/*')) {
      const prefix = grant.pattern.slice(0, -1)
      if (name.startsWith(prefix)) return true
    }
  }
  return false
}

export interface FixtureOptions {
  baseOrigin?: string
  actor?: string
  grants: Grant[]
  throw403OnForbiddenFormat?: boolean
  throw401OnAccess?: boolean
}

export interface FixtureHarness {
  registryFor: RegistryProvider
  mutationCalls: string[]
}

export async function createMultiFormatFixture(options: FixtureOptions): Promise<FixtureHarness> {
  const origin = (options.baseOrigin ?? 'http://127.0.0.1:8787').replace(/\/+$/, '')
  const actor = options.actor ?? 'tok_test_reader'
  const mutationCalls: string[] = []

  const seeds: SeedPackage[] = [
    {
      format: 'npm',
      name: '@acme/sdk',
      updatedAt: '2026-04-01T12:00:00.000Z',
      tags: { latest: '1.2.0', next: '2.0.0-beta.1' },
      releases: [
        {
          version: '1.0.0',
          createdAt: '2026-01-10T10:00:00.000Z',
          publisher: 'owner',
          yanked: true,
          metadata: {
            description: 'Acme TypeScript SDK (legacy)',
            keywords: ['acme', 'sdk', 'typescript'],
            secret_token: 'MUST_NEVER_LEAK',
          },
          files: [
            {
              name: 'sdk-1.0.0.tgz',
              contentType: 'application/gzip',
              data: fakeGzipBytes('npm-sdk-1.0.0'),
            },
          ],
        },
        {
          version: '1.2.0',
          createdAt: '2026-03-15T10:00:00.000Z',
          publisher: 'tok_ci',
          metadata: {
            description: 'Acme TypeScript SDK for private services',
            keywords: ['acme', 'sdk', 'http'],
            author: 'Acme Engineering',
            dependencies: { effect: '^4.2.1', semver: '^7.8.6' },
            api_key: 'SHOULD_BE_STRIPPED',
          },
          files: [
            {
              name: 'sdk-1.2.0.tgz',
              contentType: 'application/gzip',
              data: fakeGzipBytes('npm-sdk-1.2.0'),
            },
            {
              name: 'package.json',
              contentType: 'application/json',
              data: enc(
                JSON.stringify({ name: '@acme/sdk', version: '1.2.0', license: 'UNLICENSED' }, null, 2),
              ),
            },
          ],
        },
        {
          version: '2.0.0-beta.1',
          createdAt: '2026-04-01T12:00:00.000Z',
          publisher: 'tok_ci',
          metadata: {
            description: 'Acme TypeScript SDK v2 prerelease',
            dependencies: { effect: '^4.2.1', fflate: '^0.8.4' },
          },
          files: [
            {
              name: 'sdk-2.0.0-beta.1.tgz',
              contentType: 'application/gzip',
              data: fakeGzipBytes('npm-sdk-2.0.0-beta.1'),
            },
          ],
        },
      ],
    },
    {
      format: 'npm',
      name: '@private/vault',
      updatedAt: '2026-03-20T09:00:00.000Z',
      tags: { latest: '0.4.0' },
      releases: [
        {
          version: '0.4.0',
          createdAt: '2026-03-20T09:00:00.000Z',
          publisher: 'owner',
          metadata: { description: 'Restricted internal package' },
          files: [
            {
              name: 'vault-0.4.0.tgz',
              contentType: 'application/gzip',
              data: fakeGzipBytes('vault-0.4.0'),
            },
          ],
        },
      ],
    },
    {
      format: 'cargo',
      name: 'flarehouse-core',
      updatedAt: '2026-03-18T08:00:00.000Z',
      tags: { latest: '0.3.1' },
      releases: [
        {
          version: '0.3.1',
          createdAt: '2026-03-18T08:00:00.000Z',
          publisher: 'tok_rust',
          metadata: { description: 'Core Rust utilities for Flarehouse', keywords: ['rust', 'registry'] },
          files: [
            {
              name: 'flarehouse-core-0.3.1.crate',
              contentType: 'application/gzip',
              data: fakeGzipBytes('crate-flarehouse-core-0.3.1'),
            },
            {
              name: 'Cargo.toml',
              contentType: 'application/toml',
              data: enc('[package]\nname = "flarehouse-core"\nversion = "0.3.1"\n'),
            },
          ],
        },
      ],
    },
    {
      format: 'pypi',
      name: 'acme-ml',
      updatedAt: '2026-03-22T14:00:00.000Z',
      tags: { latest: '0.9.0' },
      releases: [
        {
          version: '0.9.0',
          createdAt: '2026-03-22T14:00:00.000Z',
          publisher: 'tok_py',
          metadata: { summary: 'Python ML helper wheel for Acme pipelines' },
          files: [
            {
              name: 'acme_ml-0.9.0-py3-none-any.whl',
              contentType: 'application/zip',
              data: fakeGzipBytes('whl-acme-ml-0.9.0'),
            },
          ],
        },
      ],
    },
    {
      format: 'oci',
      name: 'apps/worker',
      updatedAt: '2026-03-25T16:00:00.000Z',
      tags: { latest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      releases: [
        {
          version: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          createdAt: '2026-03-25T16:00:00.000Z',
          publisher: 'tok_oci',
          metadata: {
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            description: 'Worker OCI image',
          },
          files: [
            {
              name: 'manifest',
              contentType: 'application/vnd.oci.image.manifest.v1+json',
              data: enc(
                JSON.stringify({
                  schemaVersion: 2,
                  mediaType: 'application/vnd.oci.image.manifest.v1+json',
                  layers: [],
                }),
              ),
            },
            {
              name: 'blob',
              contentType: 'application/octet-stream',
              data: fakeGzipBytes('oci-layer-blob'),
            },
          ],
        },
        {
          version: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          createdAt: '2026-03-26T16:00:00.000Z',
          publisher: 'tok_oci',
          metadata: {},
          files: [
            {
              name: 'blob',
              contentType: 'application/octet-stream',
              data: fakeGzipBytes('oci-standalone-blob'),
            },
          ],
        },
      ],
    },
    {
      format: 'maven',
      name: 'com.acme/core-lib',
      updatedAt: '2026-03-11T11:00:00.000Z',
      tags: { latest: '2.1.0' },
      releases: [
        {
          version: '2.1.0',
          createdAt: '2026-03-11T11:00:00.000Z',
          publisher: 'tok_jvm',
          metadata: { groupId: 'com.acme', artifactId: 'core-lib', description: 'JVM core library' },
          files: [
            {
              name: 'core-lib-2.1.0.pom',
              contentType: 'application/xml',
              data: enc(
                '<project><groupId>com.acme</groupId><artifactId>core-lib</artifactId><version>2.1.0</version></project>',
              ),
            },
            {
              name: 'core-lib-2.1.0.jar',
              contentType: 'application/java-archive',
              data: fakeGzipBytes('maven-jar-2.1.0'),
            },
          ],
        },
      ],
    },
    {
      format: 'nuget',
      name: 'acme.client',
      updatedAt: '2026-03-12T12:00:00.000Z',
      tags: { latest: '3.0.1' },
      releases: [
        {
          version: '3.0.1',
          createdAt: '2026-03-12T12:00:00.000Z',
          publisher: 'tok_dotnet',
          metadata: {
            id: 'Acme.Client',
            description: '.NET client library for Acme',
            dependencyGroups: [
              {
                targetFramework: 'net8.0',
                dependencies: [{ id: 'System.Text.Json', range: '[8.0.0, )' }],
              },
            ],
          },
          files: [
            {
              name: 'acme.client.3.0.1.nupkg',
              contentType: 'application/zip',
              data: fakeGzipBytes('nuget-3.0.1'),
            },
          ],
        },
      ],
    },
    {
      format: 'go',
      name: 'git.acme.internal/GoSDK/client',
      updatedAt: '2026-03-14T15:00:00.000Z',
      tags: { latest: 'v1.4.2' },
      releases: [
        {
          version: 'v1.4.2',
          createdAt: '2026-03-14T15:00:00.000Z',
          publisher: 'tok_go',
          metadata: { description: 'Go client module' },
          files: [
            {
              name: 'v1.4.2.mod',
              contentType: 'text/plain; charset=utf-8',
              data: enc('module git.acme.internal/GoSDK/client\n\ngo 1.24\n'),
            },
            {
              name: 'v1.4.2.zip',
              contentType: 'application/zip',
              data: fakeGzipBytes('go-mod-zip'),
            },
          ],
        },
      ],
    },
    {
      format: 'generic',
      name: 'cli/flarehouse-ctl',
      updatedAt: '2026-03-28T18:00:00.000Z',
      tags: { latest: '1.0.0' },
      releases: [
        {
          version: '1.0.0',
          createdAt: '2026-03-28T18:00:00.000Z',
          publisher: 'owner',
          metadata: { description: 'Standalone CLI release bundle' },
          files: [
            {
              name: 'README.txt',
              contentType: 'text/plain; charset=utf-8',
              data: enc('Flarehouse CLI 1.0.0 release notes.\n'.repeat(20)),
            },
            {
              name: 'corrupted.txt',
              contentType: 'text/plain; charset=utf-8',
              data: enc('actual bytes do not match manifest digest'),
              sha256Override: '0'.repeat(64),
            },
          ],
        },
      ],
    },
  ]

  const packageMap = new Map<Format, Map<string, PackageInfo>>()
  const fileDataMap = new Map<string, StoredFile>()

  for (const seed of seeds) {
    const releases: Release[] = []
    for (const rel of seed.releases) {
      const files = []
      for (const f of rel.files) {
        const computed = f.sha256Override ?? (await digestHex('SHA-256', f.data))
        files.push({
          name: f.name,
          size: f.data.byteLength,
          sha256: computed,
          contentType: f.contentType,
        })
        fileDataMap.set(`${seed.format}\0${seed.name}\0${rel.version}\0${f.name}`, f)
      }
      releases.push({
        version: rel.version,
        createdAt: rel.createdAt,
        publisher: rel.publisher,
        metadata: rel.metadata,
        files,
        ...(rel.yanked ? { yanked: true } : {}),
      })
    }

    let fmtMap = packageMap.get(seed.format)
    if (!fmtMap) {
      fmtMap = new Map()
      packageMap.set(seed.format, fmtMap)
    }
    fmtMap.set(seed.name, {
      format: seed.format,
      name: seed.name,
      updatedAt: seed.updatedAt,
      tags: seed.tags,
      releases,
    })
  }

  const registryFor: RegistryProvider = (format: Format): Registry => {
    if (options.throw401OnAccess) {
      throw new HttpError(401, 'Unauthorized', { 'WWW-Authenticate': 'Bearer realm="flarehouse"' })
    }
    if (options.throw403OnForbiddenFormat) {
      const hasAnyGrantForFormat = options.grants.some(
        (g) => (g.format === '*' || g.format === format) && g.actions.includes('read'),
      )
      if (!hasAnyGrantForFormat) {
        throw new HttpError(403, `Forbidden for format ${format}`)
      }
    }

    const fmtMap = packageMap.get(format) ?? new Map<string, PackageInfo>()
    const base = `${origin}${FORMAT_MOUNTS[format]}`

    return {
      format,
      base,
      path: '/',
      actor,
      uploadLimit: 100_000_000,
      unpackedLimit: 64 * 1024 * 1024,
      async ingest() {
        throw new HttpError(403, 'MCP cannot publish')
      },
      async disposeUploads() {},
      uploads: {
        async start() {
          mutationCalls.push(`uploads.start:${format}`)
          throw new HttpError(403, 'MCP must never call uploads')
        },
        async read() {
          mutationCalls.push(`uploads.read:${format}`)
          throw new HttpError(403, 'MCP must never call uploads')
        },
        async append() {
          mutationCalls.push(`uploads.append:${format}`)
          throw new HttpError(403, 'MCP must never call uploads')
        },
        async remove() {
          mutationCalls.push(`uploads.remove:${format}`)
          throw new HttpError(403, 'MCP must never call uploads')
        },
      },
      can(action: Action, name: string): boolean {
        return grantAllows(options.grants, format, action, name)
      },
      require(action: Action, name: string): void {
        if (!grantAllows(options.grants, format, action, name)) {
          throw new HttpError(403, `Forbidden: ${action} on ${format}/${name}`)
        }
      },
      async get(name: string): Promise<PackageInfo | null> {
        if (!grantAllows(options.grants, format, 'read', name)) {
          throw new HttpError(403, `Forbidden: read on ${format}/${name}`)
        }
        return fmtMap.get(name) ?? null
      },
      async list(): Promise<PackageInfo[]> {
        const out: PackageInfo[] = []
        for (const pkg of fmtMap.values()) {
          if (grantAllows(options.grants, format, 'read', pkg.name)) {
            out.push(pkg)
          }
        }
        return out
      },
      async publish() {
        mutationCalls.push(`publish:${format}`)
        throw new HttpError(403, 'MCP must never call publish')
      },
      async setTags() {
        throw new Error('Unexpected tag update')
      },
      async tag() {
        mutationCalls.push(`tag:${format}`)
        throw new HttpError(403, 'MCP must never call tag')
      },
      async yank() {
        mutationCalls.push(`yank:${format}`)
        throw new HttpError(403, 'MCP must never call yank')
      },
      async download(name: string, version: string, filename: string): Promise<Response> {
        if (!grantAllows(options.grants, format, 'read', name)) {
          throw new HttpError(403, `Forbidden: download ${format}/${name}`)
        }
        const stored = fileDataMap.get(`${format}\0${name}\0${version}\0${filename}`)
        if (!stored) {
          throw new HttpError(404, 'File not found')
        }
        const copy = new Uint8Array(stored.data)
        return new Response(copy, {
          status: 200,
          headers: { 'Content-Type': stored.contentType },
        })
      },
    }
  }

  return { registryFor, mutationCalls }
}
