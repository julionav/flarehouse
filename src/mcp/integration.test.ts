import { describe, expect, it } from 'vitest'
import type { Format } from '../contract.ts'
import { randomSecret } from '../core/access.ts'
import { registry } from '../core/registry.ts'
import { routes } from '../routes.ts'
import { createServer } from '../server.ts'
import { memoryStore } from '../storage/memory.ts'
import { handleMcp, RESOURCE_TEMPLATES } from './index.ts'
import { createMultiFormatFixture } from './test-fixtures.ts'
import type { RegistryProvider } from './types.ts'

async function postMcp(
  registryFor: RegistryProvider,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return handleMcp(
    new Request('http://127.0.0.1:8787/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify(body),
    }),
    registryFor,
  )
}

async function callTool(registryFor: RegistryProvider, name: string, args: Record<string, unknown> = {}) {
  const res = await postMcp(registryFor, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  })
  const rpc = (await res.json()) as Record<string, unknown>
  return { status: res.status, rpc, result: rpc.result as Record<string, unknown> | undefined }
}

describe('Flarehouse MCP new tools, resources, canonicalization & batch memoization', () => {
  it('supports compare_versions, resolve_dependencies, multi-file verifyContent, and sort', async () => {
    const { registryFor } = await createMultiFormatFixture({
      grants: [{ format: '*', pattern: '*', actions: ['read'] }],
    })

    // compare_versions shows file & dependency diffs
    const cmp = await callTool(registryFor, 'compare_versions', {
      format: 'npm',
      name: '@acme/sdk',
      fromVersion: '1.2.0',
      toVersion: 'next',
    })
    const cmpData = cmp.result?.structuredContent as {
      from: { version: string }
      to: { version: string; resolvedVia: string }
      files: { added: Array<{ name: string }>; removed: Array<{ name: string }> }
      dependencies: { added: Array<{ name: string }>; removed: Array<{ name: string }> }
    }
    expect(cmpData.from.version).toBe('1.2.0')
    expect(cmpData.to.version).toBe('2.0.0-beta.1')
    expect(cmpData.to.resolvedVia).toBe('tag')
    expect(cmpData.files.added.some((f) => f.name === 'sdk-2.0.0-beta.1.tgz')).toBe(true)
    expect(cmpData.files.removed.some((f) => f.name === 'package.json')).toBe(true)
    expect(cmpData.dependencies.added.some((d) => d.name === 'fflate')).toBe(true)
    expect(cmpData.dependencies.removed.some((d) => d.name === 'semver')).toBe(true)

    // resolve_dependencies resolves canonical aliases across formats in parallel
    const resolved = await callTool(registryFor, 'resolve_dependencies', {
      dependencies: [
        { format: 'npm', name: '@acme/sdk', version: 'latest' },
        { format: 'maven', name: 'com.acme:core-lib' },
        { format: 'pypi', name: 'Acme_ML' },
        { format: 'nuget', name: 'Acme.Client' },
        { format: 'cargo', name: 'flarehouse_core' },
        { format: 'npm', name: '@acme/does-not-exist' },
      ],
    })
    const resData = resolved.result?.structuredContent as {
      total: number
      resolved: number
      failed: number
      results: Array<{
        ok: boolean
        name: string
        resolvedVersion?: string
        primaryFile?: { downloadUrl: string }
      }>
    }
    expect(resData.total).toBe(6)
    expect(resData.resolved).toBe(5)
    expect(resData.failed).toBe(1)
    expect(resData.results[1]?.name).toBe('com.acme/core-lib')
    expect(resData.results[1]?.primaryFile?.downloadUrl).toContain('/maven/com/acme/core-lib/2.1.0/')
    expect(resData.results[2]?.name).toBe('acme-ml')
    expect(resData.results[3]?.name).toBe('acme.client')
    expect(resData.results[4]?.name).toBe('flarehouse-core')
    expect(resData.results[5]?.ok).toBe(false)

    // Multi-file verifyContent without specifying single file
    const multiVerify = await callTool(registryFor, 'verify_integrity', {
      format: 'maven',
      name: 'com.acme/core-lib',
      verifyContent: true,
    })
    const multiData = multiVerify.result?.structuredContent as {
      verified: boolean
      files: Array<{ contentVerified: boolean; sha512: string }>
    }
    expect(multiData.verified).toBe(true)
    expect(multiData.files.length).toBe(2)
    expect(multiData.files.every((f) => f.contentVerified && f.sha512.length === 128)).toBe(true)

    // list_packages sort=updated puts most recently updated first
    const byUpdated = await callTool(registryFor, 'list_packages', { sort: 'updated', limit: 3 })
    const updData = byUpdated.result?.structuredContent as { packages: Array<{ name: string }> }
    expect(updData.packages[0]?.name).toBe('@acme/sdk')

    // OCI classifies manifest vs blob releases and prefers manifest as latest
    const ociPkg = await callTool(registryFor, 'get_package', { format: 'oci', name: 'apps/worker' })
    const ociData = ociPkg.result?.structuredContent as {
      latestVersion: string
      releases: Array<{ version: string; ociKind: string }>
    }
    expect(ociData.latestVersion).toBe(
      'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    )
    expect(ociData.releases.map((r) => r.ociKind).sort()).toEqual(['blob', 'manifest'])
  })

  it('exposes read-only flarehouse:// MCP resources with strict grant enforcement', async () => {
    const { registryFor } = await createMultiFormatFixture({
      grants: [{ format: 'npm', pattern: '@acme/*', actions: ['read'] }],
      throw403OnForbiddenFormat: true,
    })

    const tplRes = await postMcp(registryFor, { jsonrpc: '2.0', id: 1, method: 'resources/templates/list' })
    const tplBody = (await tplRes.json()) as { result: { resourceTemplates: unknown[] } }
    expect(tplBody.result.resourceTemplates).toHaveLength(RESOURCE_TEMPLATES.length)

    const listRes = await postMcp(registryFor, { jsonrpc: '2.0', id: 2, method: 'resources/list' })
    const listBody = (await listRes.json()) as { result: { resources: Array<{ uri: string }> } }
    expect(listBody.result.resources.map((r) => r.uri)).toEqual([
      'flarehouse://registry',
      'flarehouse://packages/npm/%40acme/sdk',
    ])

    // Authorized package resource succeeds
    const pkgRes = await postMcp(registryFor, {
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/read',
      params: { uri: 'flarehouse://packages/npm/%40acme/sdk' },
    })
    const pkgBody = (await pkgRes.json()) as { result: { contents: Array<{ text: string }> } }
    expect(JSON.parse(pkgBody.result.contents[0]!.text)).toMatchObject({
      name: '@acme/sdk',
      latestVersion: '1.2.0',
    })

    // Authorized text file resource succeeds
    const fileRes = await postMcp(registryFor, {
      jsonrpc: '2.0',
      id: 4,
      method: 'resources/read',
      params: { uri: 'flarehouse://files/npm/%40acme/sdk/versions/1.2.0/package.json' },
    })
    const fileBody = (await fileRes.json()) as { result: { contents: Array<{ text: string }> } }
    expect(JSON.parse(fileBody.result.contents[0]!.text)).toMatchObject({
      name: '@acme/sdk',
      version: '1.2.0',
    })

    // Unauthorized package resource fails with RESOURCE_NOT_FOUND (-32002)
    const deniedRes = await postMcp(registryFor, {
      jsonrpc: '2.0',
      id: 5,
      method: 'resources/read',
      params: { uri: 'flarehouse://packages/npm/%40private/vault' },
    })
    const deniedBody = (await deniedRes.json()) as { error: { code: number } }
    expect(deniedBody.error.code).toBe(-32002)

    // Path traversal URI fails with INVALID_PARAMS (-32602)
    const traversalRes = await postMcp(registryFor, {
      jsonrpc: '2.0',
      id: 6,
      method: 'resources/read',
      params: { uri: 'flarehouse://files/npm/%40acme/sdk/versions/1.2.0/..%2Fsecret' },
    })
    const traversalBody = (await traversalRes.json()) as { error: { code: number } }
    expect(traversalBody.error.code).toBe(-32602)
  })

  it('deduplicates list() and get() within a batch without leaking across requests', async () => {
    const { registryFor: baseReg } = await createMultiFormatFixture({
      grants: [{ format: '*', pattern: '*', actions: ['read'] }],
    })
    let listCalls = 0
    let getCalls = 0
    const countedProvider: RegistryProvider = (fmt: Format) => {
      const inner = baseReg(fmt)
      return {
        ...inner,
        async list() {
          listCalls += 1
          return inner.list()
        },
        async get(name: string) {
          getCalls += 1
          return inner.get(name)
        },
      }
    }

    const batchRes = await postMcp(countedProvider, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'registry_info', arguments: {} } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_packages', arguments: {} } },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'search_packages', arguments: { query: 'acme' } },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'get_package', arguments: { format: 'npm', name: '@acme/sdk' } },
      },
    ])
    expect(batchRes.status).toBe(200)
    const responses = (await batchRes.json()) as Array<{ id: number; result?: unknown }>
    expect(responses.map((r) => r.id)).toEqual([1, 2, 3, 4])
    // Only 8 list() calls total (1 per format), NOT 24!
    expect(listCalls).toBe(8)
    // get() for @acme/sdk was primed by list() or fetched at most once
    expect(getCalls).toBeLessThanOrEqual(1)
  })

  it('verifies generated download URLs against the real integrated Flarehouse server and memory store', async () => {
    const store = memoryStore()
    const ownerKey = randomSecret()
    const origin = 'http://127.0.0.1:8787'
    const server = createServer(store)
    const opts = { ...routes, ownerKey, origin }

    try {
      // Seed real generic (with slash in name) and maven artifacts via core registry
      const ownerId = { id: 'owner', owner: true, grants: [] }
      const seedReq = new Request(`${origin}/mcp`)
      const genericReg = registry({ store, request: seedReq, identity: ownerId, format: 'generic', origin })
      await genericReg.publish({
        name: 'cli/flarehouse-ctl',
        version: '1.0.0',
        files: [
          { name: 'README.txt', data: new TextEncoder().encode('hello generic'), contentType: 'text/plain' },
        ],
      })
      const mavenReg = registry({ store, request: seedReq, identity: ownerId, format: 'maven', origin })
      await mavenReg.publish({
        name: 'com.acme/core-lib',
        version: '2.1.0',
        files: [
          {
            name: 'core-lib-2.1.0.pom',
            data: new TextEncoder().encode('<project/>'),
            contentType: 'application/xml',
          },
        ],
      })

      // Owner key must be rejected by core at /mcp (scoped tokens only)
      const ownerMcp = await server.fetch(
        new Request(`${origin}/mcp`, {
          method: 'POST',
          headers: { authorization: `Bearer ${ownerKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        }),
        opts,
      )
      expect(ownerMcp.status).toBe(401)

      // Mint a scoped read-only token
      const tokRes = await server.fetch(
        new Request(`${origin}/api/tokens`, {
          method: 'POST',
          headers: { authorization: `Bearer ${ownerKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'mcp-reader',
            expiresAt: null,
            grants: [{ format: '*', pattern: '*', actions: ['read'] }],
          }),
        }),
        opts,
      )
      const { token } = (await tokRes.json()) as { token: string }

      // Fetch download URLs from MCP list_files and verify the REAL protocol adapters serve them 200 OK
      for (const target of [
        { format: 'generic', name: 'cli/flarehouse-ctl', expectedText: 'hello generic' },
        { format: 'maven', name: 'com.acme:core-lib', expectedText: '<project/>' },
      ]) {
        const mcpRes = await server.fetch(
          new Request(`${origin}/mcp`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'list_files', arguments: { format: target.format, name: target.name } },
            }),
          }),
          opts,
        )
        expect(mcpRes.status).toBe(200)
        const rpc = (await mcpRes.json()) as {
          result: { structuredContent: { files: Array<{ downloadUrl: string }> } }
        }
        const downloadUrl = rpc.result.structuredContent.files[0]!.downloadUrl
        const dlRes = await server.fetch(
          new Request(downloadUrl, { headers: { authorization: `Bearer ${token}` } }),
          opts,
        )
        expect(dlRes.status).toBe(200)
        expect(await dlRes.text()).toBe(target.expectedText)
      }
    } finally {
      await server.dispose()
    }
  })
})
