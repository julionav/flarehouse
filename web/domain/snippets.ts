import {
  bunFrozen,
  bunFrozenNote,
  curlWithToken,
  nugetConfig,
  goDownload,
  genericOutput,
  isOciBlobOnly,
} from '../../src/client-examples'
import { FORMAT_META, primaryFileOf } from './formatters.ts'
import type { Format, PackageInfo, Release } from './schemas.ts'

export interface Snippet {
  readonly id: string
  readonly title: string
  readonly language: string
  readonly code: string
  readonly note?: string
}

const hostFromOrigin = (origin: string): string => {
  try {
    return new URL(origin).host
  } catch {
    return origin.replace(/^https?:\/\//, '')
  }
}

const isPlainHttp = (origin: string): boolean => origin.startsWith('http://')

const SAFE_SHELL_RE = /^[A-Za-z0-9@._/:=+-]+$/

const shArg = (value: string): string =>
  SAFE_SHELL_RE.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`

const xmlEsc = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')

const tomlStr = (value: string): string =>
  `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('\r', '\\r')}"`

const tomlKey = (value: string): string => (/^[A-Za-z0-9_-]+$/.test(value) ? value : tomlStr(value))

// Go module proxy escapes uppercase ASCII letters as !<lowercase> (see scripts/smoke/go.ts).
export const escapeGoModulePath = (modulePath: string): string =>
  modulePath.replace(/[A-Z]/g, (ch) => `!${ch.toLowerCase()}`)

export const packageCoordinate = (pkg: PackageInfo, release: Release): string => {
  switch (pkg.format) {
    case 'npm':
      return `${pkg.name}@${release.version}`
    case 'cargo':
      return `${pkg.name} = { version = "${release.version}", registry = "flarehouse" }`
    case 'pypi':
      return `${pkg.name}==${release.version}`
    case 'oci': {
      const tag = Object.entries(pkg.tags).find(([, target]) => target === release.version)?.[0]
      return tag ? `${pkg.name}:${tag}` : `${pkg.name}@${release.version}`
    }
    case 'maven':
      return `${pkg.name}:${release.version}`
    case 'nuget':
      return `${pkg.name} ${release.version}`
    case 'go':
      return `${pkg.name}@${release.version}`
    case 'generic':
      return `${pkg.name}/${release.version}`
  }
}

export const buildInstallSnippets = (
  pkg: PackageInfo,
  release: Release,
  origin: string,
  canPublish: boolean,
): ReadonlyArray<Snippet> => {
  const base = origin.replace(/\/$/, '')
  const host = hostFromOrigin(base)
  const mountUrl = `${base}${FORMAT_META[pkg.format].mount}`
  const version = release.version
  const firstFile = primaryFileOf(release)?.name ?? 'artifact'
  const plainHttp = isPlainHttp(base)

  switch (pkg.format) {
    case 'npm': {
      const scope = pkg.name.startsWith('@') ? pkg.name.split('/')[0] : null
      const npmrc = scope
        ? `${scope}:registry=${mountUrl}/\n//${host}/npm/:_authToken=\${FLAREHOUSE_TOKEN}`
        : `registry=${mountUrl}/\n//${host}/npm/:_authToken=\${FLAREHOUSE_TOKEN}`
      const snippets: Array<Snippet> = [
        {
          id: 'npm-install',
          title: 'Install with Bun or npm',
          language: 'sh',
          code: `bun add ${shArg(`${pkg.name}@${version}`)}`,
          note: 'Configure your registry and token in .npmrc or bunfig.toml first.',
        },
        {
          id: 'npm-rc',
          title: '.npmrc configuration',
          language: 'ini',
          code: npmrc,
          ...(scope
            ? {}
            : {
                note: 'Unscoped registry= routes all unscoped package installs in this project through Flarehouse.',
              }),
        },
        {
          id: 'npm-bun-frozen',
          title: 'Bun CI install',
          language: 'sh',
          code: bunFrozen,
          note: bunFrozenNote,
        },
      ]
      if (canPublish) {
        snippets.push({
          id: 'npm-publish',
          title: 'Publish release',
          language: 'sh',
          code: `npm publish --registry=${shArg(`${mountUrl}/`)}`,
        })
      }
      return snippets
    }

    case 'cargo': {
      const snippets: Array<Snippet> = [
        {
          id: 'cargo-toml',
          title: 'Cargo.toml dependency',
          language: 'toml',
          code: `[dependencies]\n${tomlKey(pkg.name)} = { version = ${tomlStr(version)}, registry = "flarehouse" }`,
        },
        {
          id: 'cargo-config',
          title: '.cargo/config.toml (sparse index)',
          language: 'toml',
          code: `[registries.flarehouse]\nindex = ${tomlStr(`sparse+${mountUrl}/`)}\n\n[registry]\nglobal-credential-providers = ["cargo:token"]`,
          note: 'Export CARGO_REGISTRIES_FLAREHOUSE_TOKEN with your scoped Flarehouse token.',
        },
      ]
      if (canPublish) {
        snippets.push({
          id: 'cargo-publish',
          title: 'Publish crate',
          language: 'sh',
          code: `cargo publish --registry flarehouse`,
        })
      }
      return snippets
    }

    case 'pypi': {
      const snippets: Array<Snippet> = [
        {
          id: 'pypi-install',
          title: 'Install with uv or pip',
          language: 'sh',
          code: `uv pip install --index-url ${shArg(`${mountUrl}/simple/`)} ${shArg(`${pkg.name}==${version}`)}`,
          note: 'Authenticate via Basic auth (username __token__, password $FLAREHOUSE_TOKEN) or ~/.netrc.',
        },
      ]
      if (canPublish) {
        snippets.push({
          id: 'pypi-publish',
          title: 'Publish with uv or twine',
          language: 'sh',
          code: `UV_PUBLISH_TOKEN="$FLAREHOUSE_TOKEN" uv publish --publish-url ${shArg(`${mountUrl}/legacy/`)} dist/*`,
          note: `For Twine use TWINE_USERNAME=__token__ TWINE_PASSWORD="$FLAREHOUSE_TOKEN" twine upload --repository-url ${shArg(`${mountUrl}/legacy/`)} dist/*`,
        })
      }
      return snippets
    }

    case 'oci': {
      const tag = Object.entries(pkg.tags).find(([, target]) => target === version)?.[0]
      const ref = tag ? `${host}/${pkg.name}:${tag}` : `${host}/${pkg.name}@${version}`
      const plainFlag = plainHttp ? ' --plain-http' : ''
      const blob = isOciBlobOnly(release.files)
      const snippets: Array<Snippet> = [
        {
          id: 'oci-login',
          title: 'Authenticate with ORAS or Docker',
          language: 'sh',
          code: `printf '%s' "$FLAREHOUSE_TOKEN" | oras login${plainFlag} ${shArg(host)} -u flarehouse --password-stdin`,
          note: 'Docker login uses the same host and credentials over HTTPS.',
        },
        {
          id: 'oci-pull',
          title: blob ? 'Fetch OCI blob' : 'Pull artifact or image',
          language: 'sh',
          code: blob
            ? `oras blob fetch${plainFlag} --output blob.bin ${shArg(ref)}`
            : `oras pull${plainFlag} ${shArg(ref)}`,
          note: blob
            ? 'Run in a clean directory. A blob is one layer or configuration file.'
            : `For container runtimes use docker pull ${shArg(ref)}`,
        },
      ]
      if (canPublish) {
        snippets.push({
          id: 'oci-push',
          title: 'Push artifact or image',
          language: 'sh',
          code: `oras push${plainFlag} ${shArg(`${host}/${pkg.name}:${tag ?? 'latest'}`)} ./artifact.bin:application/octet-stream`,
        })
      }
      return snippets
    }

    case 'maven': {
      const [groupId = pkg.name, artifactId = pkg.name] = pkg.name.includes(':')
        ? pkg.name.split(':')
        : pkg.name.includes('/')
          ? [pkg.name.slice(0, pkg.name.lastIndexOf('/')), pkg.name.slice(pkg.name.lastIndexOf('/') + 1)]
          : [pkg.name, pkg.name]
      const snippets: Array<Snippet> = [
        {
          id: 'maven-dep',
          title: 'pom.xml dependency',
          language: 'xml',
          code: `<dependency>\n  <groupId>${xmlEsc(groupId)}</groupId>\n  <artifactId>${xmlEsc(artifactId)}</artifactId>\n  <version>${xmlEsc(version)}</version>\n</dependency>`,
        },
        {
          id: 'maven-repo',
          title: 'Repository configuration',
          language: 'xml',
          code: `<repository>\n  <id>flarehouse</id>\n  <url>${xmlEsc(mountUrl)}</url>\n  <releases><enabled>true</enabled><checksumPolicy>fail</checksumPolicy></releases>\n  <snapshots><enabled>false</enabled></snapshots>\n</repository>`,
          note: 'Configure server id "flarehouse" with username "flarehouse" and your token as password in ~/.m2/settings.xml.',
        },
      ]
      if (canPublish) {
        snippets.push({
          id: 'maven-deploy',
          title: 'Deploy with Maven',
          language: 'sh',
          code: `mvn -B deploy`,
          note: `Point <distributionManagement><repository><id>flarehouse</id><url>${xmlEsc(mountUrl)}</url></repository></distributionManagement> in pom.xml.`,
        })
      }
      return snippets
    }

    case 'nuget': {
      const sourceUrl = `${mountUrl}/index.json`
      const snippets: Array<Snippet> = [
        {
          id: 'nuget-source',
          title: 'Project nuget.config',
          language: 'xml',
          code: nugetConfig(sourceUrl),
          note: 'This project will use only Flarehouse. Export FLAREHOUSE_TOKEN in your shell.',
        },
        {
          id: 'nuget-install',
          title: 'Add package',
          language: 'sh',
          code: `dotnet add package ${shArg(pkg.name)} --version ${shArg(version)}`,
        },
      ]
      if (canPublish) {
        snippets.push({
          id: 'nuget-push',
          title: 'Push package',
          language: 'sh',
          code: `dotnet nuget push *.nupkg --source flarehouse`,
        })
      }
      return snippets
    }

    case 'go': {
      const escaped = escapeGoModulePath(pkg.name)
      const snippets: Array<Snippet> = [
        {
          id: 'go-get',
          title: 'Download module with GOPROXY',
          language: 'sh',
          code: goDownload(mountUrl, pkg.name, version),
          note: plainHttp
            ? 'Go requires HTTPS for netrc credentials. Replace the local HTTP origin with a trusted TLS endpoint.'
            : 'Store your scoped token as the machine password for this HTTPS host in ~/.netrc (mode 600).',
        },
      ]
      if (canPublish) {
        snippets.push({
          id: 'go-publish',
          title: 'Upload module release (.info, .mod, .zip)',
          language: 'sh',
          code: [
            `for ext in info mod zip; do`,
            `  ${curlWithToken} -X PUT \\`,
            `    --data-binary @"${version}.$ext" \\`,
            `    '${mountUrl}/${escaped}/@v/${escapeGoModulePath(version)}.'"$ext" || break`,
            `done`,
          ].join('\n'),
          note: 'Go releases become visible once all three .info, .mod, and .zip files are uploaded.',
        })
      }
      return snippets
    }

    case 'generic': {
      const url = `${mountUrl}/${encodeURIComponent(pkg.name)}/${encodeURIComponent(version)}/${encodeURIComponent(firstFile)}`
      const snippets: Array<Snippet> = [
        {
          id: 'generic-fetch',
          title: 'Download with curl',
          language: 'sh',
          code: `${curlWithToken} --create-dirs --no-clobber \\\n  --output '${genericOutput(firstFile)}' '${url}'`,
        },
      ]
      if (canPublish) {
        snippets.push({
          id: 'generic-put',
          title: 'Upload artifact',
          language: 'sh',
          code: `${curlWithToken} --upload-file ./artifact.bin '${url}'`,
          note: 'Replace artifact.bin with the local file. Use a new version or filename for different bytes.',
        })
      }
      return snippets
    }
  }
}

export const buildEmptyRegistryGuide = (
  origin: string,
): ReadonlyArray<{
  readonly format: Format
  readonly endpoint: string
  readonly example: string
}> => {
  const base = origin.replace(/\/$/, '')
  return [
    {
      format: 'npm',
      endpoint: `${base}/npm/`,
      example: `npm publish --registry=${base}/npm/`,
    },
    {
      format: 'cargo',
      endpoint: `sparse+${base}/cargo/`,
      example: `cargo publish --registry flarehouse`,
    },
    {
      format: 'pypi',
      endpoint: `${base}/pypi/legacy/`,
      example: `UV_PUBLISH_TOKEN="$FLAREHOUSE_TOKEN" uv publish --publish-url ${base}/pypi/legacy/ dist/*`,
    },
    {
      format: 'nuget',
      endpoint: `${base}/nuget/index.json`,
      example: `dotnet nuget push *.nupkg --source flarehouse`,
    },
    {
      format: 'generic',
      endpoint: `${base}/generic`,
      example: `${curlWithToken} --upload-file ./app.tar.gz ${base}/generic/app/1.0.0/app.tar.gz`,
    },
  ]
}
