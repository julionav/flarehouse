import {
  bunFrozen,
  bunFrozenNote,
  curlWithToken,
  nugetConfig,
  goDownload,
  genericOutput,
  isOciBlobOnly,
} from '../client-examples'
import type { Format, PackageInfo, Release } from '../contract.ts'
import { downloadUrlFor, isCompleteGoRelease, splitMavenCoordinate } from './formats.ts'

export interface InstallConfigSnippet {
  filename: string
  description: string
  content: string
}

export interface InstallCommandSnippet {
  tool: string
  description: string
  command: string
}

export interface InstallInstructions {
  format: Format
  name: string
  version: string
  tag: string | null
  baseUrl: string
  authEnvVar: 'FLAREHOUSE_TOKEN'
  summary: string
  config: InstallConfigSnippet[]
  commands: InstallCommandSnippet[]
  notes: string[]
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9@%+=:,./_-]+$/.test(value)) return value
  return `'${value.replaceAll("'", "'\\''")}'`
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function escapeQuoted(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

export function buildInstallInstructions(
  format: Format,
  base: string,
  pkg: PackageInfo,
  release: Release,
  matchedTag: string | null,
  requestedFile?: string,
): InstallInstructions {
  const trimmedBase = base.replace(/\/+$/, '')
  const url = new URL(trimmedBase)
  const host = url.host
  const hostname = url.hostname
  const basePath = url.pathname.replace(/\/+$/, '')
  const notes: string[] = [
    'Export a read-scoped token in FLAREHOUSE_TOKEN before running commands. Never commit tokens to source control.',
  ]
  if (release.yanked) {
    notes.unshift(
      `Warning: version ${release.version} is marked as yanked. Prefer a non-yanked release unless pinning intentionally.`,
    )
  }

  switch (format) {
    case 'npm': {
      const scopeMatch = /^(@[^/]+)\//.exec(pkg.name)
      const registryLine = scopeMatch
        ? `${scopeMatch[1]}:registry=${trimmedBase}/`
        : `registry=${trimmedBase}/`
      const authPath = `//${host}${basePath}/:_authToken=\${FLAREHOUSE_TOKEN}`
      const spec = `${pkg.name}@${release.version}`
      return {
        format,
        name: pkg.name,
        version: release.version,
        tag: matchedTag,
        baseUrl: trimmedBase,
        authEnvVar: 'FLAREHOUSE_TOKEN',
        summary: `Configure .npmrc for ${trimmedBase} and install ${spec} with Bun or npm.`,
        config: [
          {
            filename: '.npmrc',
            description: 'Project npm/Bun registry and environment-backed token configuration',
            content: `${registryLine}\n${authPath}\n`,
          },
        ],
        commands: [
          { tool: 'bun', description: 'Install with Bun', command: `bun add ${shellQuote(spec)}` },
          { tool: 'npm', description: 'Install with npm', command: `npm install ${shellQuote(spec)}` },
          { tool: 'bun', description: bunFrozenNote, command: bunFrozen },
        ],
        notes,
      }
    }

    case 'cargo': {
      const sparseIndex = `sparse+${trimmedBase}/`
      return {
        format,
        name: pkg.name,
        version: release.version,
        tag: matchedTag,
        baseUrl: trimmedBase,
        authEnvVar: 'FLAREHOUSE_TOKEN',
        summary: `Register the Flarehouse sparse Cargo index and install ${pkg.name} ${release.version}.`,
        config: [
          {
            filename: '.cargo/config.toml',
            description: 'Cargo sparse registry definition using token credential provider',
            content:
              `[registries.flarehouse]\n` +
              `index = "${escapeQuoted(sparseIndex)}"\n` +
              `credential-provider = "cargo:token"\n`,
          },
          {
            filename: 'Cargo.toml',
            description: 'Dependency entry referencing the flarehouse registry',
            content:
              `[dependencies]\n` +
              `${pkg.name} = { version = "${escapeQuoted(release.version)}", registry = "flarehouse" }\n`,
          },
        ],
        commands: [
          {
            tool: 'cargo',
            description: 'Add crate with Cargo using the FLAREHOUSE_TOKEN environment variable',
            command: `CARGO_REGISTRIES_FLAREHOUSE_TOKEN="$FLAREHOUSE_TOKEN" cargo add ${shellQuote(`${pkg.name}@${release.version}`)} --registry flarehouse`,
          },
        ],
        notes,
      }
    }

    case 'pypi': {
      const simpleUrl = `${trimmedBase}/simple/`
      const spec = `${pkg.name}==${release.version}`
      return {
        format,
        name: pkg.name,
        version: release.version,
        tag: matchedTag,
        baseUrl: trimmedBase,
        authEnvVar: 'FLAREHOUSE_TOKEN',
        summary: `Install ${spec} from Flarehouse's PEP 503 simple index at ${simpleUrl}.`,
        config: [
          {
            filename: '~/.netrc',
            description: 'Recommended credential file (chmod 600) so tokens stay out of shell arguments',
            content: `machine ${hostname}\n  login flarehouse\n  password <FLAREHOUSE_TOKEN>\n`,
          },
        ],
        commands: [
          {
            tool: 'uv',
            description: 'Install with uv using ~/.netrc credentials',
            command: `uv pip install --index-url ${shellQuote(simpleUrl)} ${shellQuote(spec)}`,
          },
          {
            tool: 'pip',
            description: 'Install with pip using ~/.netrc credentials',
            command: `pip install --index-url ${shellQuote(simpleUrl)} ${shellQuote(spec)}`,
          },
        ],
        notes: [
          ...notes,
          'Flarehouse PyPI supports HTTP Basic auth with any username and your scoped token as password, or Bearer auth.',
        ],
      }
    }

    case 'oci': {
      const plain = url.protocol === 'http:' ? ' --plain-http' : ''
      const isDigest = release.version.startsWith('sha256:')
      if (isDigest && isOciBlobOnly(release.files)) {
        const ref = shellQuote(`${host}/${pkg.name}@${release.version}`)
        return {
          format,
          name: pkg.name,
          version: release.version,
          tag: null,
          baseUrl: trimmedBase,
          authEnvVar: 'FLAREHOUSE_TOKEN',
          summary: 'Fetch a single OCI blob by immutable digest.',
          config: [],
          commands: [
            {
              tool: 'oras',
              description: 'Sign in to ORAS',
              command: `printf '%s' "$FLAREHOUSE_TOKEN" | oras login${plain} ${shellQuote(host)} -u flarehouse --password-stdin`,
            },
            {
              tool: 'oras',
              description: 'Save blob bytes in a clean directory',
              command: `oras blob fetch${plain} --output blob.bin ${ref}`,
            },
          ],
          notes,
        }
      }
      const ref = matchedTag
        ? `${host}/${pkg.name}:${matchedTag}`
        : isDigest
          ? `${host}/${pkg.name}@${release.version}`
          : `${host}/${pkg.name}:${release.version}`
      return {
        format,
        name: pkg.name,
        version: release.version,
        tag: matchedTag,
        baseUrl: trimmedBase,
        authEnvVar: 'FLAREHOUSE_TOKEN',
        summary: `Authenticate to ${host} via stdin and pull ${ref}.`,
        config: [],
        commands: [
          {
            tool: 'oras',
            description: 'Sign in to ORAS using a scoped token over stdin',
            command: `printf '%s' "$FLAREHOUSE_TOKEN" | oras login${plain} ${shellQuote(host)} -u flarehouse --password-stdin`,
          },
          {
            tool: 'docker',
            description: 'Authenticate to Flarehouse OCI registry without exposing token in process args',
            command: `printf '%s' "$FLAREHOUSE_TOKEN" | docker login ${shellQuote(host)} -u flarehouse --password-stdin`,
          },
          {
            tool: 'docker',
            description: 'Pull OCI image or artifact reference',
            command: `docker pull ${shellQuote(ref)}`,
          },
          {
            tool: 'oras',
            description: 'Pull OCI artifact with ORAS',
            command: `oras pull${plain} ${shellQuote(ref)}`,
          },
        ],
        notes: [...notes, 'Use digest references (@sha256:...) for immutable, reproducible pulls.'],
      }
    }

    case 'maven': {
      const { groupId, artifactId } = splitMavenCoordinate(pkg.name)
      return {
        format,
        name: pkg.name,
        version: release.version,
        tag: matchedTag,
        baseUrl: trimmedBase,
        authEnvVar: 'FLAREHOUSE_TOKEN',
        summary: `Configure Flarehouse Maven repository at ${trimmedBase} and add ${groupId}:${artifactId}:${release.version}.`,
        config: [
          {
            filename: '~/.m2/settings.xml',
            description: 'Maven server credentials backed by FLAREHOUSE_TOKEN environment variable',
            content:
              `<settings>\n  <servers>\n    <server>\n      <id>flarehouse</id>\n` +
              `      <username>flarehouse</username>\n      <password>\${env.FLAREHOUSE_TOKEN}</password>\n` +
              `    </server>\n  </servers>\n</settings>\n`,
          },
          {
            filename: 'pom.xml',
            description: 'Repository and dependency declarations',
            content:
              `<repository>\n  <id>flarehouse</id>\n  <url>${escapeXml(trimmedBase)}</url>\n</repository>\n\n` +
              `<dependency>\n  <groupId>${escapeXml(groupId)}</groupId>\n` +
              `  <artifactId>${escapeXml(artifactId)}</artifactId>\n  <version>${escapeXml(release.version)}</version>\n</dependency>\n`,
          },
          {
            filename: 'build.gradle.kts',
            description: 'Gradle Kotlin DSL repository and dependency',
            content:
              `repositories {\n  maven {\n    url = uri("${escapeQuoted(trimmedBase)}")\n` +
              `    credentials {\n      username = "flarehouse"\n      password = System.getenv("FLAREHOUSE_TOKEN")\n    }\n  }\n}\n` +
              `dependencies {\n  implementation("${escapeQuoted(`${groupId}:${artifactId}:${release.version}`)}")\n}\n`,
          },
        ],
        commands: [
          { tool: 'mvn', description: 'Resolve dependencies with Maven', command: 'mvn dependency:resolve' },
        ],
        notes,
      }
    }

    case 'nuget': {
      const indexUrl = `${trimmedBase}/index.json`
      return {
        format,
        name: pkg.name,
        version: release.version,
        tag: matchedTag,
        baseUrl: trimmedBase,
        authEnvVar: 'FLAREHOUSE_TOKEN',
        summary: `Add Flarehouse NuGet v3 source (${indexUrl}) and install ${pkg.name} ${release.version}.`,
        config: [
          {
            filename: 'nuget.config',
            description:
              'Project NuGet source referencing FLAREHOUSE_TOKEN via environment variable expansion',
            content: nugetConfig(indexUrl),
          },
        ],
        commands: [
          {
            tool: 'dotnet',
            description: 'Add package to a .NET project using nuget.config',
            command: `dotnet add package ${shellQuote(pkg.name)} --version ${shellQuote(release.version)}`,
          },
        ],
        notes: [...notes, 'Flarehouse NuGet accepts Basic auth, Bearer auth, or X-NuGet-ApiKey.'],
      }
    }

    case 'go': {
      const spec = `${pkg.name}@${release.version}`
      const goNotes = [
        ...notes,
        'Use HTTPS. Go withholds netrc credentials over plain HTTP. Keep GONOPROXY=none and scope GONOSUMDB to private modules.',
      ]
      if (!isCompleteGoRelease(release)) {
        goNotes.unshift(
          `Warning: Go module version ${release.version} is missing one or more required proxy files (.info, .mod, .zip) and may not resolve via GOPROXY until complete.`,
        )
      }
      return {
        format,
        name: pkg.name,
        version: release.version,
        tag: matchedTag,
        baseUrl: trimmedBase,
        authEnvVar: 'FLAREHOUSE_TOKEN',
        summary: `Point GOPROXY at ${trimmedBase} with ~/.netrc authentication and fetch ${spec}.`,
        config: [
          {
            filename: '~/.netrc',
            description: 'Go HTTP Basic credentials for the Flarehouse host (chmod 600)',
            content: `machine ${hostname}\n  login flarehouse\n  password <FLAREHOUSE_TOKEN>\n`,
          },
        ],
        commands: [
          {
            tool: 'go',
            description: 'Fetch module version through Flarehouse GOPROXY',
            command: goDownload(trimmedBase, pkg.name, release.version),
          },
        ],
        notes: goNotes,
      }
    }

    case 'generic': {
      const targetFiles = requestedFile
        ? release.files.filter((f) => f.name === requestedFile)
        : release.files
      const commands: InstallCommandSnippet[] = []
      for (const file of targetFiles) {
        const fileUrl = downloadUrlFor('generic', trimmedBase, pkg.name, release, file)
        commands.push({
          tool: 'curl',
          description: `Download ${file.name} (${file.size} bytes)`,
          command: `${curlWithToken} --create-dirs --no-clobber --output ${shellQuote(genericOutput(file.name))} ${shellQuote(fileUrl)}`,
        })
        commands.push({
          tool: 'shasum',
          description: `Verify SHA-256 checksum for ${file.name}`,
          command: `printf '%s  %s\\n' ${shellQuote(file.sha256)} ${shellQuote(genericOutput(file.name))} | shasum -a 256 -c -`,
        })
      }
      return {
        format,
        name: pkg.name,
        version: release.version,
        tag: matchedTag,
        baseUrl: trimmedBase,
        authEnvVar: 'FLAREHOUSE_TOKEN',
        summary: `Download generic artifact files for ${pkg.name}@${release.version} with Bearer auth and verify SHA-256.`,
        config: [],
        commands,
        notes,
      }
    }
  }
}
