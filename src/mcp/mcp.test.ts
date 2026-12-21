import { describe, expect, it } from 'vitest'
import { formats } from '../contract.ts'
import type { Format } from '../contract.ts'
import { handleMcp, LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS, TOOL_DEFINITIONS } from './index.ts'
import { sha256ToSri } from './integrity.ts'
import { createMultiFormatFixture } from './test-fixtures.ts'
import type { RegistryProvider } from './types.ts'

async function postMcp(
  registryFor: RegistryProvider,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  const req = new Request('http://127.0.0.1:8787/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  return handleMcp(req, registryFor)
}

async function callTool(
  registryFor: RegistryProvider,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ status: number; rpc: Record<string, unknown>; result?: Record<string, unknown> }> {
  const res = await postMcp(registryFor, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  })
  const rpc = (await res.json()) as Record<string, unknown>
  return {
    status: res.status,
    rpc,
    result: rpc.result as Record<string, unknown> | undefined,
  }
}

describe('Flarehouse MCP Streamable HTTP protocol', () => {
  it('handles initialize, protocol version negotiation, notifications/initialized, ping, and tools/list', async () => {
    const { registryFor, mutationCalls } = await createMultiFormatFixture({
      grants: [{ format: '*', pattern: '*', actions: ['read'] }],
    })

    const initRes = await postMcp(registryFor, {
      jsonrpc: '2.0',
      id: 'init-1',
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'vitest', version: '1.0.0' },
      },
    })
    expect(initRes.status).toBe(200)
    expect(initRes.headers.get('Cache-Control')).toBe('no-store')
    expect(initRes.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(initRes.headers.get('MCP-Protocol-Version')).toBe('2025-06-18')

    const initBody = (await initRes.json()) as {
      result: { protocolVersion: string; serverInfo: { name: string }; capabilities: { tools: object } }
    }
    expect(initBody.result.protocolVersion).toBe('2025-06-18')
    expect(initBody.result.serverInfo.name).toBe('flarehouse')
    expect(initBody.result.capabilities.tools).toEqual({})

    // Unknown future client version falls back to latest supported version
    const futureInit = await postMcp(registryFor, {
      jsonrpc: '2.0',
      id: 'init-2',
      method: 'initialize',
      params: { protocolVersion: '2099-01-01' },
    })
    const futureBody = (await futureInit.json()) as { result: { protocolVersion: string } }
    expect(futureBody.result.protocolVersion).toBe(LATEST_PROTOCOL_VERSION)

    // Notification returns 202 Accepted with empty body
    const notifRes = await postMcp(
      registryFor,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { 'MCP-Protocol-Version': '2025-06-18' },
    )
    expect(notifRes.status).toBe(202)
    expect(await notifRes.text()).toBe('')

    // Ping
    const pingRes = await postMcp(
      registryFor,
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { 'MCP-Protocol-Version': SUPPORTED_PROTOCOL_VERSIONS[0] },
    )
    expect(pingRes.status).toBe(200)
    expect(await pingRes.json()).toEqual({ jsonrpc: '2.0', id: 2, result: {} })

    // tools/list returns all read-only tools with readOnlyHint: true
    const listRes = await postMcp(registryFor, { jsonrpc: '2.0', id: 3, method: 'tools/list' })
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as {
      result: {
        tools: Array<{ name: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }>
      }
    }
    expect(listBody.result.tools.length).toBe(TOOL_DEFINITIONS.length)
    for (const tool of listBody.result.tools) {
      expect(tool.annotations.readOnlyHint).toBe(true)
      expect(tool.annotations.destructiveHint).toBe(false)
    }
    expect(mutationCalls).toEqual([])
  })

  it('enforces Streamable HTTP method, header, size, JSON, and batch protections', async () => {
    const { registryFor } = await createMultiFormatFixture({
      grants: [{ format: '*', pattern: '*', actions: ['read'] }],
    })

    const getRes = await handleMcp(
      new Request('http://127.0.0.1:8787/mcp', { method: 'GET', headers: { Accept: 'text/event-stream' } }),
      registryFor,
    )
    expect(getRes.status).toBe(405)
    expect(getRes.headers.get('Allow')).toBe('POST')

    const delRes = await handleMcp(
      new Request('http://127.0.0.1:8787/mcp', { method: 'DELETE' }),
      registryFor,
    )
    expect(delRes.status).toBe(405)

    const badCt = await postMcp(registryFor, '{}', { 'Content-Type': 'text/plain' })
    expect(badCt.status).toBe(415)

    const badAccept = await postMcp(
      registryFor,
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { Accept: 'text/plain' },
    )
    expect(badAccept.status).toBe(406)

    const badProto = await postMcp(
      registryFor,
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { 'MCP-Protocol-Version': '1999-01-01' },
    )
    expect(badProto.status).toBe(400)

    const badJson = await postMcp(registryFor, '{not json')
    expect(badJson.status).toBe(400)
    const badJsonBody = (await badJson.json()) as { error: { code: number } }
    expect(badJsonBody.error.code).toBe(-32700)

    const invalidRpc = await postMcp(registryFor, { hello: 'world' })
    expect(invalidRpc.status).toBe(400)
    const invalidRpcBody = (await invalidRpc.json()) as { error: { code: number } }
    expect(invalidRpcBody.error.code).toBe(-32600)

    const oversized = await postMcp(registryFor, ' '.repeat(300_000))
    expect(oversized.status).toBe(413)

    const emptyBatch = await postMcp(registryFor, [])
    expect(emptyBatch.status).toBe(400)

    const hugeBatch = await postMcp(
      registryFor,
      Array.from({ length: 21 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' })),
    )
    expect(hugeBatch.status).toBe(400)

    // Valid batch with one request and one notification
    const batchRes = await postMcp(registryFor, [
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 99, method: 'ping' },
    ])
    expect(batchRes.status).toBe(200)
    expect(await batchRes.json()).toEqual([{ jsonrpc: '2.0', id: 99, result: {} }])

    // Unknown method returns JSON-RPC -32601 on HTTP 200
    const unknownMethod = await postMcp(registryFor, { jsonrpc: '2.0', id: 5, method: 'prompts/list' })
    expect(unknownMethod.status).toBe(200)
    const unknownMethodBody = (await unknownMethod.json()) as { error: { code: number } }
    expect(unknownMethodBody.error.code).toBe(-32601)

    // Unknown tool returns JSON-RPC -32602 on HTTP 200
    const unknownTool = await callTool(registryFor, 'exec_shell', { cmd: 'id' })
    expect(unknownTool.status).toBe(200)
    expect((unknownTool.rpc.error as { code: number }).code).toBe(-32602)
  })

  it('propagates 401 auth errors cleanly with Cache-Control: no-store', async () => {
    const { registryFor } = await createMultiFormatFixture({
      grants: [{ format: '*', pattern: '*', actions: ['read'] }],
      throw401OnAccess: true,
    })

    const res = await postMcp(registryFor, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_packages', arguments: {} },
    })
    expect(res.status).toBe(401)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(res.headers.get('WWW-Authenticate')).toContain('Bearer')
  })
})

describe('Flarehouse MCP tools across all eight formats', () => {
  it('supports registry_info, list_packages, search_packages, get_package, list_versions, and list_files', async () => {
    const { registryFor, mutationCalls } = await createMultiFormatFixture({
      grants: [{ format: '*', pattern: '*', actions: ['read'] }],
    })

    const info = await callTool(registryFor, 'registry_info')
    const infoData = info.result?.structuredContent as {
      actor: string
      totalReadablePackages: number
      formats: Array<{ format: Format; readablePackageCount: number }>
    }
    expect(infoData.actor).toBe('tok_test_reader')
    expect(infoData.totalReadablePackages).toBe(9)
    expect(infoData.formats.map((f) => f.format)).toEqual([...formats])

    // list_packages with pagination & prefix
    const listed = await callTool(registryFor, 'list_packages', { format: 'npm', prefix: '@acme' })
    const listedData = listed.result?.structuredContent as {
      total: number
      packages: Array<{ name: string; latestVersion: string; hasYanked: boolean }>
    }
    expect(listedData.total).toBe(1)
    expect(listedData.packages[0]?.name).toBe('@acme/sdk')
    expect(listedData.packages[0]?.latestVersion).toBe('1.2.0')
    expect(listedData.packages[0]?.hasYanked).toBe(true)

    // search_packages ranks exact/prefix matches and never matches stripped secret keys
    const search = await callTool(registryFor, 'search_packages', { query: 'acme sdk' })
    const searchData = search.result?.structuredContent as {
      results: Array<{ format: Format; name: string }>
    }
    expect(searchData.results[0]?.name).toBe('@acme/sdk')

    const secretSearch = await callTool(registryFor, 'search_packages', { query: 'MUST_NEVER_LEAK' })
    const secretSearchData = secretSearch.result?.structuredContent as { total: number }
    expect(secretSearchData.total).toBe(0)

    // get_package strips secret-like metadata keys
    const pkg = await callTool(registryFor, 'get_package', { format: 'npm', name: '@acme/sdk' })
    const pkgData = pkg.result?.structuredContent as {
      latestVersion: string
      latestMetadata: Record<string, unknown>
      releases: Array<{ version: string; yanked: boolean }>
    }
    expect(pkgData.latestVersion).toBe('1.2.0')
    expect(pkgData.latestMetadata.author).toBe('Acme Engineering')
    expect(pkgData.latestMetadata.api_key).toBeUndefined()
    expect(pkgData.releases.map((r) => r.version)).toEqual(['2.0.0-beta.1', '1.2.0', '1.0.0'])

    // list_versions supports filtering yanked and oldest-first ordering
    const versions = await callTool(registryFor, 'list_versions', {
      format: 'npm',
      name: '@acme/sdk',
      includeYanked: false,
      order: 'oldest',
    })
    const versionsData = versions.result?.structuredContent as {
      versions: Array<{ version: string }>
    }
    expect(versionsData.versions.map((v) => v.version)).toEqual(['1.2.0', '2.0.0-beta.1'])

    // list_files resolves tags (including OCI tag -> digest) and builds accurate download URLs
    const ociFiles = await callTool(registryFor, 'list_files', {
      format: 'oci',
      name: 'apps/worker',
      version: 'latest',
    })
    const ociData = ociFiles.result?.structuredContent as {
      resolvedVia: string
      matchedTag: string
      files: Array<{ name: string; downloadUrl: string; sha256Sri: string }>
    }
    expect(ociData.resolvedVia).toBe('tag')
    expect(ociData.matchedTag).toBe('latest')
    expect(ociData.files[0]?.downloadUrl).toContain('/v2/apps/worker/manifests/sha256:')
    expect(ociData.files[0]?.sha256Sri).toMatch(/^sha256-/)

    // Go GOPROXY uppercase escaping in download URL
    const goFiles = await callTool(registryFor, 'list_files', {
      format: 'go',
      name: 'git.acme.internal/GoSDK/client',
    })
    const goData = goFiles.result?.structuredContent as {
      files: Array<{ name: string; downloadUrl: string }>
    }
    expect(goData.files[0]?.downloadUrl).toContain('/go/git.acme.internal/!go!s!d!k/client/@v/v1.4.2.mod')
    expect(mutationCalls).toEqual([])
  })

  it('safely reads bounded text files and rejects binary artifacts in read_file', async () => {
    const { registryFor } = await createMultiFormatFixture({
      grants: [{ format: '*', pattern: '*', actions: ['read'] }],
    })

    // Read OCI manifest JSON
    const manifest = await callTool(registryFor, 'read_file', {
      format: 'oci',
      name: 'apps/worker',
      version: 'latest',
      file: 'manifest',
    })
    const manifestData = manifest.result?.structuredContent as { text: string; truncated: boolean }
    expect(manifestData.truncated).toBe(false)
    expect(JSON.parse(manifestData.text)).toMatchObject({ schemaVersion: 2 })

    // Read truncated generic README.txt
    const readme = await callTool(registryFor, 'read_file', {
      format: 'generic',
      name: 'cli/flarehouse-ctl',
      file: 'README.txt',
      maxBytes: 64,
    })
    const readmeData = readme.result?.structuredContent as {
      returnedBytes: number
      truncated: boolean
      text: string
    }
    expect(readmeData.returnedBytes).toBe(64)
    expect(readmeData.truncated).toBe(true)

    // Reject binary tarball
    const binary = await callTool(registryFor, 'read_file', {
      format: 'npm',
      name: '@acme/sdk',
      version: '1.2.0',
      file: 'sdk-1.2.0.tgz',
    })
    expect(binary.result?.isError).toBe(true)

    // Reject OCI binary blob
    const blob = await callTool(registryFor, 'read_file', {
      format: 'oci',
      name: 'apps/worker',
      version: 'latest',
      file: 'blob',
    })
    expect(blob.result?.isError).toBe(true)
  })

  it('verifies integrity with hex, SRI, and live content verification (detecting corruption)', async () => {
    const { registryFor } = await createMultiFormatFixture({
      grants: [{ format: '*', pattern: '*', actions: ['read'] }],
    })

    const initial = await callTool(registryFor, 'verify_integrity', {
      format: 'npm',
      name: '@acme/sdk',
      version: '1.2.0',
      file: 'package.json',
      verifyContent: true,
    })
    const initialData = initial.result?.structuredContent as {
      verified: boolean
      files: Array<{
        sha256: string
        sha256Sri: string
        sha512: string
        sha512Sri: string
        sha1: string
        contentMatchesManifest: boolean
      }>
    }
    expect(initialData.verified).toBe(true)
    const fileEntry = initialData.files[0]!
    expect(fileEntry.contentMatchesManifest).toBe(true)
    expect(fileEntry.sha512).toHaveLength(128)
    expect(fileEntry.sha512Sri).toMatch(/^sha512-/)
    expect(fileEntry.sha1).toHaveLength(40)

    // Verify expectedSha256 in SRI format
    const sriCheck = await callTool(registryFor, 'verify_integrity', {
      format: 'npm',
      name: '@acme/sdk',
      version: '1.2.0',
      file: 'package.json',
      expectedSha256: sha256ToSri(fileEntry.sha256),
    })
    expect((sriCheck.result?.structuredContent as { verified: boolean } | undefined)?.verified).toBe(true)

    // Mismatched expectedSha256 reports verified: false
    const wrongCheck = await callTool(registryFor, 'verify_integrity', {
      format: 'npm',
      name: '@acme/sdk',
      version: '1.2.0',
      file: 'package.json',
      expectedSha256: 'f'.repeat(64),
    })
    expect((wrongCheck.result?.structuredContent as { verified: boolean } | undefined)?.verified).toBe(false)

    // Corrupted stored content is caught when verifyContent: true
    const corrupted = await callTool(registryFor, 'verify_integrity', {
      format: 'generic',
      name: 'cli/flarehouse-ctl',
      file: 'corrupted.txt',
      verifyContent: true,
    })
    const corruptedData = corrupted.result?.structuredContent as {
      verified: boolean
      files: Array<{ contentMatchesManifest: boolean }>
    }
    expect(corruptedData.verified).toBe(false)
    expect(corruptedData.files[0]?.contentMatchesManifest).toBe(false)
  })

  it('fetches a standalone OCI blob by digest instead of trying to pull a manifest', async () => {
    const { registryFor } = await createMultiFormatFixture({
      grants: [{ format: 'oci', pattern: 'apps/worker', actions: ['read'] }],
    })
    const version = 'sha256:' + 'b'.repeat(64)
    const result = await callTool(registryFor, 'get_install_instructions', {
      format: 'oci',
      name: 'apps/worker',
      version,
    })
    const instructions = result.result?.structuredContent as { commands: Array<{ command: string }> }
    expect(instructions.commands.map((item) => item.command)).toContain(
      `oras blob fetch --plain-http --output blob.bin 127.0.0.1:8787/apps/worker@${version}`,
    )
  })

  it('generates safe install instructions across all eight formats without embedding tokens', async () => {
    const { registryFor } = await createMultiFormatFixture({
      grants: [{ format: '*', pattern: '*', actions: ['read'] }],
    })

    const cases: Array<{ format: Format; name: string; version?: string; expectSubstring: string }> = [
      { format: 'npm', name: '@acme/sdk', expectSubstring: '@acme:registry=http://127.0.0.1:8787/npm/' },
      { format: 'cargo', name: 'flarehouse-core', expectSubstring: 'sparse+http://127.0.0.1:8787/cargo/' },
      { format: 'pypi', name: 'acme-ml', expectSubstring: 'http://127.0.0.1:8787/pypi/simple/' },
      {
        format: 'oci',
        name: 'apps/worker',
        version: 'latest',
        expectSubstring: '127.0.0.1:8787/apps/worker:latest',
      },
      { format: 'maven', name: 'com.acme:core-lib', expectSubstring: '<groupId>com.acme</groupId>' },
      { format: 'nuget', name: 'Acme.Client', expectSubstring: 'http://127.0.0.1:8787/nuget/index.json' },
      {
        format: 'go',
        name: 'git.acme.internal/GoSDK/client',
        expectSubstring: 'GOPROXY=http://127.0.0.1:8787/go GONOPROXY=none',
      },
      {
        format: 'generic',
        name: 'cli/flarehouse-ctl',
        expectSubstring: '/generic/cli%2Fflarehouse-ctl/1.0.0/README.txt',
      },
    ]

    for (const tc of cases) {
      const res = await callTool(registryFor, 'get_install_instructions', {
        format: tc.format,
        name: tc.name,
        ...(tc.version ? { version: tc.version } : {}),
      })
      expect(res.result?.isError).toBeUndefined()
      const text = JSON.stringify(res.result?.structuredContent)
      expect(text).toContain(tc.expectSubstring)
      if (tc.format === 'npm') {
        expect(text).toContain(
          'BUN_CONFIG_CONNECT_ATTEMPT_DELAY_MS=0 bun install --frozen-lockfile --ignore-scripts',
        )
        expect(text).toContain('reviewed bun.lock')
      }
      expect(text).toContain('FLAREHOUSE_TOKEN')
      expect(text).not.toContain('tok_test_reader')
      expect(text).not.toMatch(/--extra-index-url|--api-key|--token |,direct|curl -fsSL/)
    }

    // Yanked version produces explicit warning
    const yanked = await callTool(registryFor, 'get_install_instructions', {
      format: 'npm',
      name: '@acme/sdk',
      version: '1.0.0',
    })
    const yankedData = yanked.result?.structuredContent as { yanked: boolean; notes: string[] }
    expect(yankedData.yanked).toBe(true)
    expect(yankedData.notes.some((n) => n.toLowerCase().includes('yanked'))).toBe(true)
  })
})

describe('Flarehouse MCP authorization & input security', () => {
  it('strictly enforces scoped read grants and never leaks unauthorized packages', async () => {
    const { registryFor } = await createMultiFormatFixture({
      actor: 'tok_scoped_acme',
      grants: [{ format: 'npm', pattern: '@acme/*', actions: ['read'] }],
      throw403OnForbiddenFormat: true,
    })

    // Multi-format list tolerates 403 on other formats and only shows @acme/sdk
    const listAll = await callTool(registryFor, 'list_packages')
    const listAllData = listAll.result?.structuredContent as {
      total: number
      packages: Array<{ format: Format; name: string }>
    }
    expect(listAllData.total).toBe(1)
    expect(listAllData.packages[0]?.name).toBe('@acme/sdk')

    // Search cannot discover @private/vault or cargo/pypi packages
    const searchPrivate = await callTool(registryFor, 'search_packages', { query: 'vault' })
    expect((searchPrivate.result?.structuredContent as { total: number } | undefined)?.total).toBe(0)

    // Direct access to unauthorized package returns safe tool error
    const forbiddenGet = await callTool(registryFor, 'get_package', {
      format: 'npm',
      name: '@private/vault',
    })
    expect(forbiddenGet.result?.isError).toBe(true)

    const forbiddenInstall = await callTool(registryFor, 'get_install_instructions', {
      format: 'cargo',
      name: 'flarehouse-core',
    })
    expect(forbiddenInstall.result?.isError).toBe(true)

    // Publish-only token has zero read access
    const publishOnly = await createMultiFormatFixture({
      actor: 'tok_publish_only',
      grants: [{ format: '*', pattern: '*', actions: ['publish'] }],
    })
    const pubList = await callTool(publishOnly.registryFor, 'list_packages')
    expect((pubList.result?.structuredContent as { total: number } | undefined)?.total).toBe(0)
    const pubGet = await callTool(publishOnly.registryFor, 'get_package', {
      format: 'npm',
      name: '@acme/sdk',
    })
    expect(pubGet.result?.isError).toBe(true)
  })

  it('rejects reserved names, path traversal, and invalid inputs', async () => {
    const { registryFor } = await createMultiFormatFixture({
      grants: [{ format: '*', pattern: '*', actions: ['read'] }],
    })

    const badNames = [
      '__proto__',
      'prototype',
      'constructor',
      '../etc/passwd',
      '@acme/../vault',
      'a//b',
      'bad\0name',
    ]
    for (const bad of badNames) {
      const res = await callTool(registryFor, 'get_package', { format: 'npm', name: bad })
      expect((res.rpc.error as { code: number }).code).toBe(-32602)
    }

    const badFiles = ['../secret', 'dir/file.txt', '__proto__', 'constructor', 'a\nb']
    for (const bad of badFiles) {
      const res = await callTool(registryFor, 'read_file', {
        format: 'npm',
        name: '@acme/sdk',
        file: bad,
      })
      expect((res.rpc.error as { code: number }).code).toBe(-32602)
    }

    const unknownArg = await callTool(registryFor, 'list_packages', { format: 'npm', shell: 'whoami' })
    expect((unknownArg.rpc.error as { code: number }).code).toBe(-32602)
  })
})
