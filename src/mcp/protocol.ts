import { HttpError } from '../contract.ts'
import { readBoundedStream, UTF8_FATAL_DECODER } from './integrity.ts'
import { createRequestScopedRegistryProvider } from './memo.ts'
import { listResources, readResource, RESOURCE_TEMPLATES } from './resources.ts'
import { TOOL_DEFINITIONS } from './tool-defs.ts'
import { executeTool } from './tools.ts'
import {
  JSON_RPC_ERRORS,
  LATEST_PROTOCOL_VERSION,
  McpRpcError,
  SERVER_INFO,
  SERVER_INSTRUCTIONS,
  SUPPORTED_PROTOCOL_VERSIONS,
} from './types.ts'
import type { JsonRpcId, JsonRpcResponse, McpProtocolVersion, RegistryProvider } from './types.ts'
import { isRecord } from './validate.ts'

const MAX_REQUEST_BYTES = 262_144
const MAX_BATCH_SIZE = 20
const MAX_BATCH_CONCURRENCY = 2
const SUPPORTED_VERSION_SET = new Set<string>(SUPPORTED_PROTOCOL_VERSIONS)

function baseHeaders(protocolVersion?: McpProtocolVersion): Headers {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Authorization, Origin, MCP-Protocol-Version',
  })
  if (protocolVersion) {
    headers.set('MCP-Protocol-Version', protocolVersion)
  }
  return headers
}

function jsonResponse(
  body: unknown,
  status = 200,
  protocolVersion?: McpProtocolVersion,
  extraHeaders?: HeadersInit,
): Response {
  const headers = baseHeaders(protocolVersion)
  headers.set('Content-Type', 'application/json; charset=utf-8')
  if (extraHeaders) {
    const extra = new Headers(extraHeaders)
    extra.forEach((value, key) => headers.set(key, value))
  }
  return new Response(JSON.stringify(body), { status, headers })
}

function rpcErrorResponse(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  }
}

function isJsonMediaType(contentType: string | null): boolean {
  if (!contentType) return false
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return mediaType === 'application/json'
}

function acceptsJson(acceptHeader: string | null): boolean {
  if (!acceptHeader || acceptHeader.trim() === '') return true
  const ranges = acceptHeader.split(',')
  for (const rawRange of ranges) {
    const parts = rawRange
      .split(';')
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part.length > 0)
    const mediaType = parts[0]
    if (!mediaType) continue
    let q = 1
    for (let i = 1; i < parts.length; i += 1) {
      const param = parts[i]!
      if (param.startsWith('q=')) {
        const parsed = Number.parseFloat(param.slice(2))
        q = Number.isFinite(parsed) ? parsed : 0
      }
    }
    if (q <= 0) continue
    if (mediaType === 'application/json' || mediaType === 'application/*' || mediaType === '*/*') {
      return true
    }
  }
  return false
}

function parseProtocolVersionHeader(header: string | null): McpProtocolVersion | undefined {
  if (header === null) return undefined
  const trimmed = header.trim()
  if (!SUPPORTED_VERSION_SET.has(trimmed)) {
    throw new HttpError(
      400,
      `Unsupported MCP-Protocol-Version "${trimmed}". Supported versions: ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}.`,
    )
  }
  return trimmed as McpProtocolVersion
}

function isValidRpcId(value: unknown): value is JsonRpcId {
  if (value === null) return true
  if (typeof value === 'string') return value.length <= 256
  if (typeof value === 'number') return Number.isFinite(value)
  return false
}

function negotiateVersion(requested: unknown): McpProtocolVersion {
  if (typeof requested === 'string' && SUPPORTED_VERSION_SET.has(requested)) {
    return requested as McpProtocolVersion
  }
  return LATEST_PROTOCOL_VERSION
}

interface DispatchOutcome {
  response: JsonRpcResponse | null
  negotiatedVersion?: McpProtocolVersion
}

async function dispatchMessage(raw: unknown, registryFor: RegistryProvider): Promise<DispatchOutcome> {
  if (!isRecord(raw) || raw.jsonrpc !== '2.0') {
    return {
      response: rpcErrorResponse(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid JSON-RPC 2.0 message.'),
    }
  }

  const hasId = Object.hasOwn(raw, 'id')
  const hasMethod = Object.hasOwn(raw, 'method')

  if (!hasMethod) {
    if (hasId && isValidRpcId(raw.id) && (Object.hasOwn(raw, 'result') || Object.hasOwn(raw, 'error'))) {
      return { response: null }
    }
    return {
      response: rpcErrorResponse(
        null,
        JSON_RPC_ERRORS.INVALID_REQUEST,
        'Invalid JSON-RPC request: missing method.',
      ),
    }
  }

  if (typeof raw.method !== 'string' || raw.method.length === 0 || raw.method.length > 128) {
    const id = hasId && isValidRpcId(raw.id) ? raw.id : null
    return {
      response: rpcErrorResponse(id, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid JSON-RPC method name.'),
    }
  }

  const params = raw.params
  if (params !== undefined && !isRecord(params)) {
    if (!hasId) return { response: null }
    const id = isValidRpcId(raw.id) ? raw.id : null
    return {
      response: rpcErrorResponse(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'JSON-RPC "params" must be an object.'),
    }
  }

  if (!hasId) {
    return { response: null }
  }

  if (!isValidRpcId(raw.id)) {
    return {
      response: rpcErrorResponse(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid JSON-RPC "id".'),
    }
  }

  const id: JsonRpcId = raw.id
  const method = raw.method

  try {
    switch (method) {
      case 'initialize': {
        const version = negotiateVersion(params?.protocolVersion)
        return {
          negotiatedVersion: version,
          response: {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: version,
              capabilities: {
                tools: {},
                resources: { subscribe: false, listChanged: false },
              },
              serverInfo: SERVER_INFO,
              instructions: SERVER_INSTRUCTIONS,
            },
          },
        }
      }

      case 'ping':
        return { response: { jsonrpc: '2.0', id, result: {} } }

      case 'tools/list':
        return { response: { jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } } }

      case 'tools/call': {
        if (!params || typeof params.name !== 'string' || params.name.length === 0) {
          throw new McpRpcError(
            JSON_RPC_ERRORS.INVALID_PARAMS,
            'Missing required string "name" in tools/call params.',
          )
        }
        const toolResult = await executeTool(params.name, params.arguments, registryFor)
        return {
          response: {
            jsonrpc: '2.0',
            id,
            result: toolResult as unknown as Record<string, unknown>,
          },
        }
      }

      case 'resources/list': {
        const result = await listResources(registryFor)
        return { response: { jsonrpc: '2.0', id, result } }
      }

      case 'resources/templates/list':
        return {
          response: { jsonrpc: '2.0', id, result: { resourceTemplates: RESOURCE_TEMPLATES } },
        }

      case 'resources/read': {
        if (!params || typeof params.uri !== 'string' || params.uri.length === 0) {
          throw new McpRpcError(
            JSON_RPC_ERRORS.INVALID_PARAMS,
            'Missing required string "uri" in resources/read params.',
          )
        }
        const result = await readResource(params.uri, registryFor)
        return { response: { jsonrpc: '2.0', id, result } }
      }

      default:
        return {
          response: rpcErrorResponse(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method "${method}" not found.`),
        }
    }
  } catch (err) {
    if (err instanceof HttpError && (err.status === 401 || err.status === 413)) {
      throw err
    }
    if (err instanceof McpRpcError) {
      return { response: rpcErrorResponse(id, err.code, err.message, err.data) }
    }
    return {
      response: rpcErrorResponse(id, JSON_RPC_ERRORS.INTERNAL_ERROR, 'Internal server error.'),
    }
  }
}

async function dispatchBatch(
  items: readonly unknown[],
  registryFor: RegistryProvider,
): Promise<DispatchOutcome[]> {
  const outcomes: DispatchOutcome[] = Array.from({ length: items.length })
  let nextIndex = 0
  let remaining = 4 * 1024 * 1024
  let fatal: unknown = null
  const workerCount = Math.min(MAX_BATCH_CONCURRENCY, items.length)

  async function worker(): Promise<void> {
    while (true) {
      if (fatal) return
      const idx = nextIndex
      if (idx >= items.length) return
      nextIndex += 1
      let outcome: DispatchOutcome
      try {
        outcome = await dispatchMessage(items[idx], registryFor)
      } catch (err) {
        fatal = err
        return
      }
      if (outcome.response) {
        remaining -= new TextEncoder().encode(JSON.stringify(outcome.response)).byteLength
        if (remaining < 0) {
          outcomes[idx] = {
            response: rpcErrorResponse(
              outcome.response.id,
              JSON_RPC_ERRORS.INVALID_REQUEST,
              'Batch result exceeds 4 MiB. Request fewer items.',
            ),
          }
          continue
        }
      }
      outcomes[idx] = outcome
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  if (fatal) throw fatal
  return outcomes
}

function invalidRequest(status: number, message: string, version?: McpProtocolVersion): Response {
  return jsonResponse(rpcErrorResponse(null, JSON_RPC_ERRORS.INVALID_REQUEST, message), status, version)
}

export async function handleMcp(request: Request, registryFor: RegistryProvider): Promise<Response> {
  const method = request.method.toUpperCase()
  if (method !== 'POST') {
    const headers = baseHeaders()
    headers.set('Allow', 'POST')
    headers.set('Content-Type', 'application/json; charset=utf-8')
    return new Response(
      JSON.stringify({
        error:
          method === 'GET'
            ? 'Stateless MCP server does not provide a GET SSE stream. Use POST.'
            : method === 'DELETE'
              ? 'Stateless MCP server does not maintain sessions.'
              : 'Method not allowed. Use POST.',
      }),
      { status: 405, headers },
    )
  }

  let headerVersion: McpProtocolVersion | undefined
  try {
    headerVersion = parseProtocolVersionHeader(request.headers.get('MCP-Protocol-Version'))
  } catch (err) {
    return invalidRequest(
      400,
      err instanceof HttpError ? err.message : 'Invalid MCP-Protocol-Version header.',
    )
  }

  if (!isJsonMediaType(request.headers.get('Content-Type'))) {
    return invalidRequest(415, 'Content-Type must be application/json.', headerVersion)
  }

  if (!acceptsJson(request.headers.get('Accept'))) {
    return invalidRequest(406, 'Accept header must allow application/json.', headerVersion)
  }

  const contentLengthHeader = request.headers.get('Content-Length')
  if (contentLengthHeader !== null) {
    const declared = Number.parseInt(contentLengthHeader, 10)
    if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) {
      return invalidRequest(413, 'Request payload exceeds maximum allowed size.', headerVersion)
    }
  }

  const { data, truncated } = await readBoundedStream(request.body, MAX_REQUEST_BYTES)
  if (truncated) {
    return invalidRequest(413, 'Request payload exceeds maximum allowed size.', headerVersion)
  }

  let payload: unknown
  try {
    payload = JSON.parse(UTF8_FATAL_DECODER.decode(data))
  } catch {
    return jsonResponse(
      rpcErrorResponse(
        null,
        JSON_RPC_ERRORS.PARSE_ERROR,
        'Parse error: request body is not valid UTF-8 JSON.',
      ),
      400,
      headerVersion,
    )
  }

  const scopedRegistryFor = createRequestScopedRegistryProvider(registryFor)

  try {
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        return jsonResponse(
          rpcErrorResponse(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: empty JSON-RPC batch.'),
          400,
          headerVersion,
        )
      }
      if (payload.length > MAX_BATCH_SIZE) {
        return jsonResponse(
          rpcErrorResponse(
            null,
            JSON_RPC_ERRORS.INVALID_REQUEST,
            `Invalid Request: batch size exceeds maximum of ${MAX_BATCH_SIZE}.`,
          ),
          400,
          headerVersion,
        )
      }

      const outcomes = await dispatchBatch(payload, scopedRegistryFor)
      const responses: JsonRpcResponse[] = []
      let negotiated: McpProtocolVersion | undefined = headerVersion
      for (const outcome of outcomes) {
        if (outcome.negotiatedVersion) negotiated = outcome.negotiatedVersion
        if (outcome.response) responses.push(outcome.response)
      }

      if (responses.length === 0) {
        return new Response(null, { status: 202, headers: baseHeaders(negotiated) })
      }
      return jsonResponse(responses, 200, negotiated)
    }

    const outcome = await dispatchMessage(payload, scopedRegistryFor)
    const effectiveVersion = outcome.negotiatedVersion ?? headerVersion
    if (!outcome.response) {
      return new Response(null, { status: 202, headers: baseHeaders(effectiveVersion) })
    }
    const status =
      'error' in outcome.response && outcome.response.error.code === JSON_RPC_ERRORS.INVALID_REQUEST
        ? 400
        : 200
    return jsonResponse(outcome.response, status, effectiveVersion)
  } catch (err) {
    if (err instanceof HttpError && err.status === 401) {
      return jsonResponse({ error: 'Authentication required.' }, 401, headerVersion, err.headers)
    }
    if (err instanceof HttpError && err.status === 413) {
      return invalidRequest(413, err.message, headerVersion)
    }
    return jsonResponse(
      rpcErrorResponse(null, JSON_RPC_ERRORS.INTERNAL_ERROR, 'Internal server error.'),
      500,
      headerVersion,
    )
  }
}
