import { curlWithToken, goDownload } from '../../src/client-examples'
import { grantMatches } from '../../src/permissions'
import { packageName } from '../../src/core/http'
import type { Action, Format, Grant } from '../../src/contract.ts'

export interface FormatSpec {
  id: Format
  title: string
  mount: string
  auth: string
  storage: string
  description: string
  snippetLabel: string
  snippet: string
}

export interface PolicyCheck {
  request: string
  allowed: boolean
  note?: string
}

export interface PolicyProfile {
  id: 'ci' | 'mcp' | 'release'
  summary: string
  expiry: string
  sample: { format: Format; name: string; action: Action }
  grants: Grant[]
  checks: PolicyCheck[]
}

const LOCAL = 'http://127.0.0.1:8787'

export const FORMAT_SPECS: Record<Format, FormatSpec> = {
  npm: {
    id: 'npm',
    title: 'npm Registry',
    mount: '/npm',
    auth: 'Bearer or Basic (opaque token as password)',
    storage: 'Immutable tarballs, dist-tags, SHA-256 digests',
    description:
      'Publish scoped or unscoped JavaScript and TypeScript packages with dist-tag updates and native Bun or npm client compatibility.',
    snippetLabel: 'Project .npmrc for the @team scope (localhost)',
    snippet: `@team:registry=${LOCAL}/npm/
//127.0.0.1:8787/npm/:_authToken=\${FLAREHOUSE_TOKEN}

# Then run npm publish --registry=${LOCAL}/npm/`,
  },
  cargo: {
    id: 'cargo',
    title: 'Cargo Sparse Registry',
    mount: '/cargo',
    auth: 'Raw Authorization header or Bearer',
    storage: 'Sparse index (auth-required), immutable .crate archives, yank/unyank',
    description:
      'Host private Rust crates over the Cargo sparse registry protocol with ETag/304 index reads, publishing, and yanking.',
    snippetLabel: 'Project-local .cargo/config.toml & publish (localhost)',
    snippet: `[registries.flarehouse]
index = "sparse+${LOCAL}/cargo/"

[registry]
global-credential-providers = ["cargo:token"]

# CARGO_REGISTRIES_FLAREHOUSE_TOKEN="$FLAREHOUSE_TOKEN" cargo publish --registry flarehouse`,
  },
  pypi: {
    id: 'pypi',
    title: 'PyPI Simple Repository',
    mount: '/pypi',
    auth: 'Basic (token as password) or Bearer',
    storage: 'PEP 503 HTML & PEP 691 JSON Simple API, appendable wheels & sdists',
    description:
      'Serve private Python wheels and sdists with HTTP Range support for fast uv metadata reads, PEP 592 yanking, and legacy upload.',
    snippetLabel: 'uv publish & uv pip install (localhost)',
    snippet: `UV_PUBLISH_TOKEN="$FLAREHOUSE_TOKEN" \\
  uv publish --publish-url ${LOCAL}/pypi/legacy/ dist/*

# Store __token__ and $FLAREHOUSE_TOKEN in ~/.netrc (mode 600), then install:
uv pip install --index-url ${LOCAL}/pypi/simple/ internal-wheel`,
  },
  oci: {
    id: 'oci',
    title: 'OCI Distribution Registry',
    mount: '/v2',
    auth: 'Bearer or Basic (token as password)',
    storage: 'Digest-addressed blobs, manifests & mutable tags mapped to digests',
    description:
      'Store private container images and OCI artifacts under /v2 with digest-verified blob storage and tag-to-manifest references.',
    snippetLabel: 'OCI login & push (localhost)',
    snippet: `printf '%s' "$FLAREHOUSE_TOKEN" | oras login --plain-http \\
  127.0.0.1:8787 --username flarehouse --password-stdin

oras push --plain-http 127.0.0.1:8787/team/model:1.0.0 \\
  ./model.bin:application/octet-stream`,
  },
  maven: {
    id: 'maven',
    title: 'Maven Repository',
    mount: '/maven',
    auth: 'Basic (token as password) or Bearer',
    storage: 'Canonical groupId/artifactId JARs, POMs & generated checksums',
    description:
      'Publish private JVM artifacts and POM metadata using standard Maven layout and isolated -s settings.xml credentials.',
    snippetLabel: 'Authenticated PUT or mvn -s settings.xml deploy (localhost)',
    snippet: `${curlWithToken} \\
  --upload-file ./core-1.0.0.jar \\
  ${LOCAL}/maven/org/internal/core/1.0.0/core-1.0.0.jar`,
  },
  nuget: {
    id: 'nuget',
    title: 'NuGet v3 Feed',
    mount: '/nuget',
    auth: 'X-NuGet-ApiKey, Bearer, or Basic',
    storage: 'v3 service index, flat-container .nupkg/.nuspec & unlist/relist',
    description:
      'Host private .NET packages with canonical lowercase IDs, SemVer 2.0 normalization, and project-local nuget.config support.',
    snippetLabel: 'dotnet nuget push with local config (localhost)',
    snippet: `# Configure the flarehouse source in nuget.config.
# Use ${LOCAL}/nuget/index.json with Basic credentials
# and %FLAREHOUSE_TOKEN% as the password.
dotnet nuget push Internal.Core.1.0.0.nupkg --source flarehouse`,
  },
  go: {
    id: 'go',
    title: 'Go Module Proxy',
    mount: '/go',
    auth: 'Bearer or Basic (token as password)',
    storage: 'GOPROXY .info/.mod/.zip files via authenticated per-file PUTs',
    description:
      'Serve private Go modules via the standard GOPROXY protocol paired with authenticated immutable per-file PUT publication.',
    snippetLabel: 'Download a private module over HTTPS',
    snippet: `# Add registry.example.com to ~/.netrc (mode 600).
# Use login flarehouse and your read token as password.
${goDownload('https://registry.example.com/go', 'example.com/team/kit', 'v1.0.0')}`,
  },
  generic: {
    id: 'generic',
    title: 'Generic Versioned Artifacts',
    mount: '/generic',
    auth: 'Bearer or Basic (token as password)',
    storage: 'Immutable files at /generic/<encodedName>/<version>/<filename>',
    description:
      'Store arbitrary versioned binaries, tarballs, schemas, or release bundles with single-segment filenames, ETag, and Range support.',
    snippetLabel: 'Upload & download release file (localhost)',
    snippet: `url=${LOCAL}/generic/releases%2Fcli/2.1.0/cli-linux-arm64.tar.gz
${curlWithToken} \\
  --upload-file ./cli-linux-arm64.tar.gz "$url"

${curlWithToken} \\
  --no-clobber --output ./download.tar.gz "$url"`,
  },
}

export const POLICY_PROFILES: Record<PolicyProfile['id'], PolicyProfile> = {
  ci: {
    id: 'ci',
    summary:
      'Publishes scoped npm packages and generic release files from CI without tag management or token admin rights.',
    expiry: 'expiresAt: 90d',
    sample: { format: 'npm', name: '@team/sdk', action: 'publish' },
    grants: [
      { format: 'npm', pattern: '@team/*', actions: ['read', 'publish'] },
      { format: 'generic', pattern: 'releases/*', actions: ['publish'] },
    ],
    checks: [
      { request: 'PUT /npm/@team/sdk', allowed: true },
      { request: 'GET /npm/@team/sdk', allowed: true },
      { request: 'PUT /npm/other-pkg', allowed: false },
      { request: 'POST /api/tokens', allowed: false, note: 'Owner only' },
    ],
  },
  mcp: {
    id: 'mcp',
    summary:
      'Scoped read-only token for POST /mcp across all eight formats. Cookies and the owner secret are rejected at /mcp.',
    expiry: 'expiresAt: 30d',
    sample: { format: 'cargo', name: 'core-wire', action: 'read' },
    grants: [{ format: '*', pattern: '*', actions: ['read'] }],
    checks: [
      { request: 'POST /mcp (search_packages / verify_integrity)', allowed: true },
      { request: 'GET /cargo/co/re/core-wire', allowed: true },
      { request: 'PUT /npm/@team/sdk', allowed: false },
      { request: 'DELETE /api/tokens/<id>', allowed: false, note: 'Owner only' },
    ],
  },
  release: {
    id: 'release',
    summary:
      'Promotes dist-tags and yanks broken versions on @team/* and exact crate core-wire without publish or token admin rights.',
    expiry: 'expiresAt: 14d',
    sample: { format: 'cargo', name: 'core-wire', action: 'manage' },
    grants: [
      { format: 'npm', pattern: '@team/*', actions: ['read', 'manage'] },
      { format: 'cargo', pattern: 'core-wire', actions: ['read', 'manage'] },
    ],
    checks: [
      { request: 'PUT /npm/-/package/@team%2Fsdk/dist-tags/latest', allowed: true },
      { request: 'DELETE /cargo/api/v1/crates/core-wire/0.8.0/yank', allowed: true },
      { request: 'PUT /npm/@team/sdk (new tarball)', allowed: false, note: 'No publish' },
      { request: 'GET /api/tokens', allowed: false, note: 'Owner only' },
    ],
  },
}

// Never send values entered into this example to the registry.
export function evaluatesAllowed(
  grants: readonly Grant[],
  format: Format,
  name: string,
  action: Action,
): boolean {
  try {
    const canonical = packageName(name.trim())
    return grants.some((grant) => grantMatches(grant, format, canonical, action))
  } catch {
    return false
  }
}
