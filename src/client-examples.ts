// Shared, secret-free examples for the public page, console and MCP responses.
// printf is a shell builtin. curl reads the token header through stdin, never argv.
export const curlWithToken = `printf 'Authorization: Bearer %s\\n' "$FLAREHOUSE_TOKEN" | curl --fail --silent --show-error --header @-`

// Race address families on the current invocation only. The CLI still honors
// .npmrc, certificate verification and the lockfile's original integrity pins.
export const bunFrozen =
  'BUN_CONFIG_CONNECT_ATTEMPT_DELAY_MS=0 bun install --frozen-lockfile --ignore-scripts'
export const bunFrozenNote =
  'For a reviewed bun.lock on Bun 1.5+. Races up to four network addresses and disables lifecycle scripts.'

export function nugetConfig(source: string) {
  const url = new URL(source)
  const local = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  const escaped = url.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
  return `<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <clear />
    <add key="flarehouse" value="${escaped}"${local ? ' allowInsecureConnections="true"' : ''} />
  </packageSources>
  <packageSourceCredentials>
    <flarehouse>
      <add key="Username" value="flarehouse" />
      <add key="ClearTextPassword" value="%FLAREHOUSE_TOKEN%" />
    </flarehouse>
  </packageSourceCredentials>
</configuration>`
}

export function goDownload(proxy: string, name: string, version: string) {
  return `GOPROXY=${proxy} GONOPROXY=none GONOSUMDB=${name} go mod download ${name}@${version}`
}

export function isOciBlobOnly(files: readonly { name: string }[]) {
  return files.length === 1 && files[0]?.name === 'blob'
}

export function genericOutput(name: string) {
  // Prefix even dotfiles. A package author must never pick the user's shell or npm configuration as a destination.
  return './flarehouse-files/artifact-' + name
}
