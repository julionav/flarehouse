import type { PackageInfo, Registry, Release } from '../../src/contract.ts'
import { HttpError } from '../../src/contract.ts'

export interface BenchResult {
  readonly section: 'adapter' | 'http'
  readonly scenario: string
  readonly samples: number
  readonly meanMs: number
  readonly p50Ms: number
  readonly p95Ms: number
  readonly opsPerSec: number
  readonly bytes: number
}

export const BASE = 'http://127.0.0.1:8787/npm'

export function makeSyntheticPackage(
  name: string,
  versionCount: number,
  latestReadmeBytes: number,
): PackageInfo {
  const unscoped = name.includes('/') ? name.slice(name.indexOf('/') + 1) : name
  const readme =
    latestReadmeBytes > 0
      ? `# ${name}\n` +
        'Documentation line for Flarehouse npm read benchmark.\n'.repeat(Math.ceil(latestReadmeBytes / 54))
      : ''
  const releases: Release[] = []
  for (let i = 0; i < versionCount; i++) {
    const version = `1.${Math.floor(i / 25)}.${i % 25}`
    releases.push({
      version,
      createdAt: `2026-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
      publisher: 'bench_owner',
      files: [
        {
          name: `${unscoped}-${version}.tgz`,
          size: 16384,
          sha256: i.toString(16).padStart(64, 'a'),
          contentType: 'application/octet-stream',
        },
      ],
      metadata: {
        name,
        version,
        description: `Package ${name} release ${version} utilities for flarehouse`,
        main: './dist/index.js',
        types: './dist/index.d.ts',
        license: 'MIT',
        keywords: ['flarehouse', 'npm', 'bench', `bucket-${i % 8}`],
        homepage: `https://example.invalid/${name}`,
        repository: { type: 'git', url: `https://example.invalid/${name}.git` },
        author: { name: 'Bench Maintainer', email: 'bench@example.invalid' },
        dependencies: {
          '@bench/core': '^1.0.0',
          '@bench/schema': '^2.1.0',
          '@bench/http': '^3.0.4',
          '@bench/utils': '^4.2.0',
          '@bench/logger': '^1.5.2',
        },
        devDependencies: {
          typescript: '^5.9.0',
          vitest: '^5.1.0',
          oxlint: '^1.90.0',
        },
        peerDependencies: { react: '>=18' },
        peerDependenciesMeta: { react: { optional: true } },
        engines: { node: '>=20' },
        scripts: { build: 'tsc', test: 'vitest run', lint: 'oxlint' },
        exports: { '.': { import: './dist/index.js', types: './dist/index.d.ts' } },
        readme: i === versionCount - 1 ? readme : '',
        readmeFilename: 'README.md',
        dist: {
          shasum: i.toString(16).padStart(40, 'b'),
          integrity: `sha512-${'A'.repeat(86)}==`,
          fileCount: 14,
          unpackedSize: 48200,
        },
      },
    })
  }
  const latest = releases.at(-1)!.version
  return {
    format: 'npm',
    name,
    updatedAt: '2026-06-01T00:00:00.000Z',
    tags: { latest, next: latest },
    releases,
  }
}

export function makeMemoryRegistry(
  packagesByName: Map<string, PackageInfo>,
  allPackages: readonly PackageInfo[],
  path: string,
): Registry {
  const unsupported = (): never => {
    throw new HttpError(500, 'Unexpected write in read benchmark')
  }
  return {
    format: 'npm',
    base: BASE,
    path,
    actor: 'bench_reader',
    uploadLimit: 16 * 1024 * 1024,
    unpackedLimit: 64 * 1024 * 1024,
    ingest: unsupported,
    disposeUploads: async () => {},
    uploads: { start: unsupported, read: unsupported, append: unsupported, remove: unsupported },
    can: () => true,
    require: () => {},
    get: async (name) => packagesByName.get(name) ?? null,
    list: async () => [...allPackages],
    publish: unsupported,
    setTags: unsupported,
    tag: unsupported,
    yank: unsupported,
    download: unsupported,
  }
}

export async function runBench(
  section: 'adapter' | 'http',
  scenario: string,
  warmup: number,
  samples: number,
  fn: (i: number) => Promise<number> | number,
): Promise<BenchResult> {
  let lastBytes = 0
  for (let i = 0; i < warmup; i++) {
    lastBytes = await fn(i)
  }
  const times: number[] = []
  const wallStart = performance.now()
  for (let i = 0; i < samples; i++) {
    const start = performance.now()
    lastBytes = await fn(i)
    times.push(performance.now() - start)
  }
  const wallMs = performance.now() - wallStart
  times.sort((a, b) => a - b)
  const p = (q: number) => Number((times[Math.ceil(q * times.length) - 1] ?? 0).toFixed(4))
  return {
    section,
    scenario,
    samples,
    meanMs: Number((wallMs / samples).toFixed(4)),
    p50Ms: p(0.5),
    p95Ms: p(0.95),
    opsPerSec: Number(((samples * 1000) / wallMs).toFixed(1)),
    bytes: lastBytes,
  }
}
