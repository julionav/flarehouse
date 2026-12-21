import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { redact, smokeEnv } from './env'

function writeLine(stream: NodeJS.WriteStream, message: string): void {
  stream.write(`${message}\n`)
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Smoke assertion failed: ${message}`)
  }
}

async function runSmokeAgainst(baseUrl: string, token: string): Promise<void> {
  const endpoint = `${baseUrl}/mcp`
  const authHeaders: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  }

  // 0. Unauthenticated POST /mcp must be rejected with 401
  const unauthRes = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
  })
  assert(unauthRes.status === 401, `Unauthenticated POST /mcp expected 401, got ${unauthRes.status}`)

  // 1. Stateless Streamable HTTP: GET and DELETE must return 405
  const getRes = await fetch(endpoint, {
    method: 'GET',
    headers: { ...authHeaders, Accept: 'text/event-stream' },
  })
  assert(getRes.status === 405, `GET /mcp expected 405, got ${getRes.status}`)
  assert(getRes.headers.get('allow')?.includes('POST'), 'GET /mcp missing Allow: POST header')

  const delRes = await fetch(endpoint, {
    method: 'DELETE',
    headers: authHeaders,
  })
  assert(delRes.status === 405, `DELETE /mcp expected 405, got ${delRes.status}`)

  // 2. Unsupported MCP-Protocol-Version must return 400
  const badProtoRes = await fetch(endpoint, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '1999-01-01',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
  })
  assert(
    badProtoRes.status === 400,
    `Unsupported MCP-Protocol-Version expected 400, got ${badProtoRes.status}`,
  )

  async function rpc(
    body: unknown,
    protocolVersion?: string,
  ): Promise<{ res: Response; text: string; json: Record<string, unknown> | null }> {
    const headers: Record<string, string> = {
      ...authHeaders,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    }
    if (protocolVersion) {
      headers['MCP-Protocol-Version'] = protocolVersion
    }
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    const text = await res.text()
    assert(!text.includes(token), 'Secret token leaked in MCP response body!')
    const json = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : null
    return { res, text, json }
  }

  // 3. Initialize
  const init = await rpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'flarehouse-smoke', version: '0.1.0' },
    },
  })
  assert(init.res.status === 200, `initialize expected 200, got ${init.res.status}`)
  assert(init.res.headers.get('cache-control') === 'no-store', 'initialize missing Cache-Control: no-store')
  const initResult = init.json?.result as {
    protocolVersion: string
    serverInfo: { name: string }
    capabilities: { tools?: object }
  }
  assert(initResult?.serverInfo?.name === 'flarehouse', 'serverInfo.name must be flarehouse')
  assert(Boolean(initResult?.capabilities?.tools), 'server must advertise tools capability')
  const negotiated = initResult.protocolVersion

  // 4. notifications/initialized -> 202 Accepted
  const initialized = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, negotiated)
  assert(
    initialized.res.status === 202,
    `notifications/initialized expected 202, got ${initialized.res.status}`,
  )
  assert(initialized.text === '', 'notifications/initialized must have empty body')

  // 5. ping
  const ping = await rpc({ jsonrpc: '2.0', id: 2, method: 'ping' }, negotiated)
  assert(ping.res.status === 200, `ping expected 200, got ${ping.res.status}`)

  // 6. tools/list
  const toolsList = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, negotiated)
  assert(toolsList.res.status === 200, `tools/list expected 200, got ${toolsList.res.status}`)
  const tools = (
    toolsList.json?.result as { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> }
  )?.tools
  assert(Array.isArray(tools) && tools.length >= 11, 'Expected at least 11 MCP tools')
  for (const tool of tools) {
    assert(tool.annotations?.readOnlyHint === true, `Tool ${tool.name} must declare readOnlyHint: true`)
  }

  // 7. registry_info & list_packages
  const regInfo = await rpc(
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'registry_info', arguments: {} } },
    negotiated,
  )
  assert(regInfo.res.status === 200, `registry_info expected 200, got ${regInfo.res.status}`)

  let pkgList = await rpc(
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'list_packages', arguments: { limit: 10 } },
    },
    negotiated,
  )
  assert(pkgList.res.status === 200, `list_packages expected 200, got ${pkgList.res.status}`)
  let listStructured = (
    pkgList.json?.result as {
      structuredContent?: { packages?: Array<{ format: string; name: string }> }
    }
  )?.structuredContent
  let packages = listStructured?.packages ?? []

  // If registry is empty and token can publish a unique generic text artifact, seed one for full tool coverage
  let seededFile: { format: string; name: string; file: string; expectedText: string } | null = null
  if (packages.length === 0) {
    const uniqueName = `mcp-smoke-${crypto.randomUUID().slice(0, 8)}`
    const sampleText = `Flarehouse MCP smoke artifact ${uniqueName}\n`
    const seedRes = await fetch(`${baseUrl}/generic/${uniqueName}/1.0.0/README.txt`, {
      method: 'PUT',
      headers: {
        ...authHeaders,
        'Content-Type': 'text/plain; charset=utf-8',
      },
      body: sampleText,
    })
    if (seedRes.ok) {
      seededFile = { format: 'generic', name: uniqueName, file: 'README.txt', expectedText: sampleText }
      pkgList = await rpc(
        {
          jsonrpc: '2.0',
          id: 50,
          method: 'tools/call',
          params: { name: 'list_packages', arguments: { limit: 10 } },
        },
        negotiated,
      )
      assert(pkgList.res.status === 200, `list_packages after seed expected 200, got ${pkgList.res.status}`)
      listStructured = (
        pkgList.json?.result as {
          structuredContent?: { packages?: Array<{ format: string; name: string }> }
        }
      )?.structuredContent
      packages = listStructured?.packages ?? []
    }
  }

  // 8. Exercise package-specific tools if readable packages exist
  if (packages.length > 0) {
    const sample = seededFile ?? packages[0]!
    const calls: Array<{ id: number; name: string; arguments: Record<string, unknown> }> = [
      { id: 6, name: 'search_packages', arguments: { query: sample.name } },
      { id: 7, name: 'get_package', arguments: { format: sample.format, name: sample.name } },
      { id: 8, name: 'list_versions', arguments: { format: sample.format, name: sample.name } },
      { id: 9, name: 'list_files', arguments: { format: sample.format, name: sample.name } },
      { id: 10, name: 'verify_integrity', arguments: { format: sample.format, name: sample.name } },
      { id: 11, name: 'get_install_instructions', arguments: { format: sample.format, name: sample.name } },
    ]
    for (const c of calls) {
      const res = await rpc(
        { jsonrpc: '2.0', id: c.id, method: 'tools/call', params: { name: c.name, arguments: c.arguments } },
        negotiated,
      )
      assert(res.res.status === 200, `${c.name} expected 200, got ${res.res.status}`)
      const toolResult = res.json?.result as { isError?: boolean }
      assert(!toolResult?.isError, `${c.name} returned tool error`)
    }

    if (seededFile) {
      const readRes = await rpc(
        {
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: {
            name: 'read_file',
            arguments: { format: seededFile.format, name: seededFile.name, file: seededFile.file },
          },
        },
        negotiated,
      )
      assert(readRes.res.status === 200, `read_file expected 200, got ${readRes.res.status}`)
      const readData = (readRes.json?.result as { structuredContent?: { text?: string } })?.structuredContent
      assert(readData?.text === seededFile.expectedText, 'read_file content mismatch against seeded artifact')

      const verifyRes = await rpc(
        {
          jsonrpc: '2.0',
          id: 13,
          method: 'tools/call',
          params: {
            name: 'verify_integrity',
            arguments: {
              format: seededFile.format,
              name: seededFile.name,
              file: seededFile.file,
              verifyContent: true,
            },
          },
        },
        negotiated,
      )
      assert(
        verifyRes.res.status === 200,
        `verify_integrity content expected 200, got ${verifyRes.res.status}`,
      )
      const verifyData = (verifyRes.json?.result as { structuredContent?: { verified?: boolean } })
        ?.structuredContent
      assert(verifyData?.verified === true, 'verify_integrity content verification failed on seeded artifact')

      const cmpRes = await rpc(
        {
          jsonrpc: '2.0',
          id: 14,
          method: 'tools/call',
          params: {
            name: 'compare_versions',
            arguments: { format: seededFile.format, name: seededFile.name, fromVersion: '1.0.0' },
          },
        },
        negotiated,
      )
      assert(cmpRes.res.status === 200, `compare_versions expected 200, got ${cmpRes.res.status}`)

      const batchResolve = await rpc(
        {
          jsonrpc: '2.0',
          id: 15,
          method: 'tools/call',
          params: {
            name: 'resolve_dependencies',
            arguments: {
              dependencies: [{ format: seededFile.format, name: seededFile.name }],
            },
          },
        },
        negotiated,
      )
      assert(
        batchResolve.res.status === 200,
        `resolve_dependencies expected 200, got ${batchResolve.res.status}`,
      )
      const resolveData = (
        batchResolve.json?.result as {
          structuredContent?: {
            resolved?: number
            results?: Array<{ primaryFile?: { downloadUrl?: string } }>
          }
        }
      )?.structuredContent
      assert(resolveData?.resolved === 1, 'resolve_dependencies failed on seeded artifact')
      const dlUrl = resolveData?.results?.[0]?.primaryFile?.downloadUrl
      assert(
        typeof dlUrl === 'string' && dlUrl.startsWith(baseUrl),
        'Invalid downloadUrl from resolve_dependencies',
      )
      const dlRes = await fetch(dlUrl, { headers: authHeaders })
      assert(dlRes.status === 200, `Generated downloadUrl returned ${dlRes.status}`)
      assert((await dlRes.text()) === seededFile.expectedText, 'Downloaded artifact bytes did not match')
    }
  }

  // 9. MCP Resources (templates, list, read)
  const tplRes = await rpc({ jsonrpc: '2.0', id: 20, method: 'resources/templates/list' }, negotiated)
  assert(tplRes.res.status === 200, `resources/templates/list expected 200, got ${tplRes.res.status}`)
  const resList = await rpc({ jsonrpc: '2.0', id: 21, method: 'resources/list' }, negotiated)
  assert(resList.res.status === 200, `resources/list expected 200, got ${resList.res.status}`)
  const regResource = await rpc(
    { jsonrpc: '2.0', id: 22, method: 'resources/read', params: { uri: 'flarehouse://registry' } },
    negotiated,
  )
  assert(regResource.res.status === 200, `resources/read expected 200, got ${regResource.res.status}`)

  const client = new Client({ name: 'flarehouse-smoke', version: '1.0.0' })
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(endpoint), { requestInit: { headers: authHeaders } }),
    )
    const discovered = await client.listTools()
    assert(
      discovered.tools.length === 11 && discovered.tools.every((t) => t.annotations?.readOnlyHint),
      'SDK must discover all 11 read-only tools',
    )
    const overview = await client.callTool({ name: 'registry_info', arguments: {} })
    assert(!overview.isError && !JSON.stringify(overview).includes(token), 'SDK registry info must be safe')
    const resources = await client.readResource({ uri: 'flarehouse://registry' })
    assert(resources.contents.length === 1, 'SDK registry resource must be readable')
  } finally {
    await client.close()
  }

  writeLine(
    process.stdout,
    `MCP smoke OK (${endpoint}, protocol=${negotiated}, tools=${tools.length}, readablePackages=${packages.length})`,
  )
}

const { origin, token } = smokeEnv()
try {
  await runSmokeAgainst(origin, token)
} catch (error) {
  writeLine(process.stderr, redact(error instanceof Error ? error.message : String(error)))
  process.exitCode = 1
}
