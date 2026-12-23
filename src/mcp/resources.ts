import { formats } from '../contract.ts'
import { runReadFile } from './tools-artifacts.ts'
import { runGetPackage, runRegistryInfo } from './tools-catalog.ts'
import { listReadableAcrossFormats } from './tools-shared.ts'
import { JSON_RPC_ERRORS, McpRpcError, ToolExecutionError } from './types.ts'
import type { McpResource, McpResourceContent, McpResourceTemplate, RegistryProvider } from './types.ts'
import {
  encodePathSegments,
  parseFilename,
  parseFormat,
  parsePackageName,
  parseVersionOrTag,
} from './validate.ts'

const MAX_LISTED_RESOURCES = 100
const MAX_URI_LENGTH = 1024

export const RESOURCE_TEMPLATES: readonly McpResourceTemplate[] = [
  {
    uriTemplate: 'flarehouse://registry',
    name: 'Registry Overview',
    description: 'Supported formats, protocol base URLs, actor identity, and readable package counts.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'flarehouse://packages/{format}/{name}',
    name: 'Package Metadata',
    description:
      'Detailed package metadata, tags, dependencies, and release summaries for a readable package.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'flarehouse://files/{format}/{name}/versions/{version}/{file}',
    name: 'Release Text File',
    description: 'Bounded UTF-8 text or manifest file from an authorized package release.',
    mimeType: 'text/plain',
  },
]

function safeDecodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new McpRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'Malformed percent-encoding in resource URI.')
  }
}

export async function listResources(registryFor: RegistryProvider): Promise<{ resources: McpResource[] }> {
  const resources: McpResource[] = [
    {
      uri: 'flarehouse://registry',
      name: 'Flarehouse Registry Overview',
      description: 'Supported formats, protocol base URLs, and readable package counts.',
      mimeType: 'application/json',
    },
  ]

  const perFormat = await listReadableAcrossFormats(registryFor, formats, true)
  const packages = perFormat
    .flatMap((entry) => entry.packages)
    .sort((a, b) => a.format.localeCompare(b.format) || a.name.localeCompare(b.name))
    .slice(0, MAX_LISTED_RESOURCES)

  for (const pkg of packages) {
    resources.push({
      uri: `flarehouse://packages/${pkg.format}/${encodePathSegments(pkg.name)}`,
      name: `${pkg.format}:${pkg.name}`,
      description: `Flarehouse ${pkg.format} package ${pkg.name} (${pkg.releases.length} releases)`,
      mimeType: 'application/json',
    })
  }

  return { resources }
}

export async function readResource(
  uri: string,
  registryFor: RegistryProvider,
): Promise<{ contents: McpResourceContent[] }> {
  if (uri.length === 0 || uri.length > MAX_URI_LENGTH || !uri.startsWith('flarehouse://')) {
    throw new McpRpcError(
      JSON_RPC_ERRORS.INVALID_PARAMS,
      'Invalid resource URI: expected a flarehouse:// URI.',
    )
  }

  try {
    if (uri === 'flarehouse://registry') {
      const result = await runRegistryInfo({}, registryFor)
      const text = result.content[0]?.text ?? '{}'
      return {
        contents: [{ uri, mimeType: 'application/json', text }],
      }
    }

    if (uri.startsWith('flarehouse://packages/')) {
      const rest = uri.slice('flarehouse://packages/'.length)
      const firstSlash = rest.indexOf('/')
      if (firstSlash <= 0 || firstSlash >= rest.length - 1) {
        throw new McpRpcError(
          JSON_RPC_ERRORS.INVALID_PARAMS,
          'Invalid package resource URI: expected flarehouse://packages/{format}/{name}.',
        )
      }
      const format = parseFormat(safeDecodeSegment(rest.slice(0, firstSlash)))
      const decodedName = rest
        .slice(firstSlash + 1)
        .split('/')
        .map(safeDecodeSegment)
        .join('/')
      const name = parsePackageName(decodedName)
      const result = await runGetPackage({ format, name }, registryFor)
      return {
        contents: [{ uri, mimeType: 'application/json', text: result.content[0]?.text ?? '{}' }],
      }
    }

    if (uri.startsWith('flarehouse://files/')) {
      const rest = uri.slice('flarehouse://files/'.length)
      const rawParts = rest.split('/')
      // Minimum: <format>/<name>/versions/<version>/<file> => 5 parts
      if (rawParts.length < 5 || rawParts[rawParts.length - 3] !== 'versions') {
        throw new McpRpcError(
          JSON_RPC_ERRORS.INVALID_PARAMS,
          'Invalid file resource URI: expected flarehouse://files/{format}/{name}/versions/{version}/{file}.',
        )
      }
      const format = parseFormat(safeDecodeSegment(rawParts[0]!))
      const name = parsePackageName(
        rawParts
          .slice(1, rawParts.length - 3)
          .map(safeDecodeSegment)
          .join('/'),
      )
      const version = parseVersionOrTag(safeDecodeSegment(rawParts[rawParts.length - 2]!))
      const file = parseFilename(safeDecodeSegment(rawParts[rawParts.length - 1]!))

      const result = await runReadFile({ format, name, version, file }, registryFor)
      const structured = result.structuredContent as { contentType?: string; text?: string } | undefined
      const rawType = structured?.contentType?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
      const safeMimeType =
        rawType === 'application/json' || rawType.endsWith('+json')
          ? 'application/json'
          : 'text/plain; charset=utf-8'
      return {
        contents: [
          {
            uri,
            mimeType: safeMimeType,
            text: structured?.text ?? '',
          },
        ],
      }
    }

    throw new McpRpcError(
      JSON_RPC_ERRORS.INVALID_PARAMS,
      'Unsupported flarehouse:// resource path. Use flarehouse://registry, flarehouse://packages/{format}/{name}, or flarehouse://files/{format}/{name}/versions/{version}/{file}.',
    )
  } catch (err) {
    if (err instanceof ToolExecutionError) {
      throw new McpRpcError(JSON_RPC_ERRORS.RESOURCE_NOT_FOUND, err.message, { uri })
    }
    throw err
  }
}
