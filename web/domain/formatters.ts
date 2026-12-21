import type { FileInfo, Format, PackageInfo, Release } from './schemas.ts'

export const FORMAT_META: Readonly<
  Record<
    Format,
    {
      readonly label: string
      readonly mount: string
      readonly description: string
    }
  >
> = {
  npm: { label: 'npm', mount: '/npm', description: 'JavaScript & TypeScript packages' },
  cargo: { label: 'Cargo', mount: '/cargo', description: 'Rust crates sparse index' },
  pypi: { label: 'PyPI', mount: '/pypi', description: 'Python wheels & source distributions' },
  oci: { label: 'OCI', mount: '/v2', description: 'Container images & OCI artifacts' },
  maven: { label: 'Maven', mount: '/maven', description: 'JVM artifacts & POM metadata' },
  nuget: { label: 'NuGet', mount: '/nuget', description: '.NET nupkg packages' },
  go: { label: 'Go', mount: '/go', description: 'Go module proxy archives' },
  generic: { label: 'Generic', mount: '/generic', description: 'Versioned arbitrary files' },
}

export const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB'] as const
  let value = bytes / 1024
  let unitIndex = 0
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024
    unitIndex += 1
  }
  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2
  return `${value.toFixed(decimals)} ${units[unitIndex]}`
}

export const formatDateShort = (iso: string): string => {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return iso
  const d = new Date(ts)
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return `${months[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`
}

export const formatDateTimeUtc = (iso: string): string => {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return iso
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`
}

export const formatRelativeTime = (iso: string, nowMs: number = Date.now()): string => {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return iso
  const diffSec = Math.round((nowMs - ts) / 1000)
  const abs = Math.abs(diffSec)
  const future = diffSec < 0

  const label =
    abs < 45
      ? 'just now'
      : abs < 3600
        ? `${Math.max(1, Math.round(abs / 60))}m`
        : abs < 86400
          ? `${Math.round(abs / 3600)}h`
          : abs < 86400 * 30
            ? `${Math.round(abs / 86400)}d`
            : formatDateShort(iso)

  if (label === 'just now' || abs >= 86400 * 30) return label
  return future ? `in ${label}` : `${label} ago`
}

export const shortDigest = (sha256: string): string =>
  sha256.length > 16 ? `${sha256.slice(0, 12)}…${sha256.slice(-4)}` : sha256

export const hexToSriSha256 = (hex: string): string => {
  const clean = hex.trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(clean)) return `sha256:${clean}`
  const bytes = new Uint8Array(32)
  for (let i = 0; i < 32; i++) {
    bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return `sha256-${btoa(binary)}`
}

export const totalReleaseBytes = (release: Release): number =>
  release.files.reduce((sum, file) => sum + file.size, 0)

export const latestReleaseOf = (pkg: PackageInfo): Release | undefined => {
  const latestTag = pkg.tags['latest']
  if (latestTag !== undefined) {
    const tagged = pkg.releases.find((r) => r.version === latestTag)
    if (tagged !== undefined) return tagged
  }
  if (pkg.format === 'oci') {
    const manifest = pkg.releases.findLast((r) => r.files.some((file) => file.name === 'manifest'))
    if (manifest) return manifest
  }
  for (let i = pkg.releases.length - 1; i >= 0; i--) {
    const rel = pkg.releases[i]
    if (rel !== undefined && rel.yanked !== true) return rel
  }
  return pkg.releases[pkg.releases.length - 1]
}

export const tagsForVersion = (pkg: PackageInfo, version: string): ReadonlyArray<string> =>
  Object.entries(pkg.tags)
    .filter(([, target]) => target === version)
    .map(([tag]) => tag)
    .sort((a, b) => (a === 'latest' ? -1 : b === 'latest' ? 1 : a.localeCompare(b)))

export const fileDownloadUrl = (format: Format, name: string, version: string, file: string): string => {
  const params = new URLSearchParams({ format, name, version, file })
  return `/api/file?${params.toString()}`
}

export const primaryFileOf = (release: Release): FileInfo | undefined => release.files[0]

export const metadataEntries = (
  metadata: Readonly<Record<string, unknown>>,
): ReadonlyArray<{ readonly key: string; readonly value: string }> => {
  const entries: Array<{ readonly key: string; readonly value: string }> = []
  for (const [key, raw] of Object.entries(metadata)) {
    if (raw === null || raw === undefined) continue
    if (typeof raw === 'string' && raw.trim().length > 0) {
      entries.push({ key, value: raw })
    } else if (typeof raw === 'number' || typeof raw === 'boolean') {
      entries.push({ key, value: String(raw) })
    } else if (Array.isArray(raw) && raw.length > 0 && raw.every((item) => typeof item === 'string')) {
      entries.push({ key, value: raw.join(', ') })
    } else if (typeof raw === 'object' && !Array.isArray(raw)) {
      const rec = raw as Record<string, unknown>
      if (typeof rec['url'] === 'string' && rec['url'].trim().length > 0) {
        entries.push({ key, value: rec['url'] })
      } else if (typeof rec['name'] === 'string' && rec['name'].trim().length > 0) {
        entries.push({ key, value: rec['name'] })
      } else {
        const count = Object.keys(rec).length
        if (count > 0) {
          entries.push({ key, value: `${count} ${count === 1 ? 'entry' : 'entries'}` })
        }
      }
    }
  }
  return entries
}
