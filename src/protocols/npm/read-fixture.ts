import type { Release } from '../../contract.ts'
export const BASE = 'http://127.0.0.1:8787/npm'

export function makeRelease(
  name: string,
  version: string,
  idx: number,
  extra: Record<string, unknown> = {},
): Release {
  const unscoped = name.includes('/') ? name.slice(name.indexOf('/') + 1) : name
  return {
    version,
    createdAt: `2026-01-${String((idx % 28) + 1).padStart(2, '0')}T00:00:${String(idx % 60).padStart(2, '0')}.000Z`,
    publisher: 'owner',
    files: [
      {
        name: `${unscoped}-${version}.tgz`,
        size: 1024,
        sha256: idx.toString(16).padStart(64, 'a'),
        contentType: 'application/octet-stream',
      },
    ],
    metadata: {
      name,
      version,
      description: `Release ${version} — café 🚀`,
      keywords: ['flarehouse', 'unicode-テスト'],
      dependencies: { '@acme/dep': `^${version}` },
      readme: `# ${name} ${version}\nUnicode: café 🚀 日本語`,
      readmeFilename: 'README.md',
      dist: {
        shasum: idx.toString(16).padStart(40, 'b'),
        integrity: `sha512-${'B'.repeat(86)}==`,
        fileCount: 3,
        unpackedSize: 2048,
      },
      ...extra,
    },
  }
}
