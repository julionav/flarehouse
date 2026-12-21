import { runCompareVersions, runResolveDependencies } from './tools-analysis.ts'
import {
  runGetInstallInstructions,
  runListFiles,
  runReadFile,
  runVerifyIntegrity,
} from './tools-artifacts.ts'
import {
  runGetPackage,
  runListPackages,
  runListVersions,
  runRegistryInfo,
  runSearchPackages,
} from './tools-catalog.ts'
import { formatToolError } from './tools-shared.ts'
import { JSON_RPC_ERRORS, McpRpcError, ToolExecutionError } from './types.ts'
import type { McpToolResult, RegistryProvider } from './types.ts'
import { isRecord } from './validate.ts'

type ToolHandler = (args: Record<string, unknown>, registryFor: RegistryProvider) => Promise<McpToolResult>

const TOOL_HANDLERS: ReadonlyMap<string, ToolHandler> = new Map<string, ToolHandler>([
  ['registry_info', runRegistryInfo],
  ['list_packages', runListPackages],
  ['search_packages', runSearchPackages],
  ['get_package', runGetPackage],
  ['list_versions', runListVersions],
  ['list_files', runListFiles],
  ['read_file', runReadFile],
  ['verify_integrity', runVerifyIntegrity],
  ['get_install_instructions', runGetInstallInstructions],
  ['compare_versions', runCompareVersions],
  ['resolve_dependencies', runResolveDependencies],
])

export async function executeTool(
  name: string,
  rawArguments: unknown,
  registryFor: RegistryProvider,
): Promise<McpToolResult> {
  const handler = TOOL_HANDLERS.get(name)
  if (!handler) {
    throw new McpRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown tool "${name}".`)
  }

  let args: Record<string, unknown>
  if (rawArguments === undefined) {
    args = {}
  } else if (isRecord(rawArguments)) {
    args = rawArguments
  } else {
    throw new McpRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'Tool "arguments" must be a JSON object.')
  }

  try {
    return await handler(args, registryFor)
  } catch (err) {
    if (err instanceof ToolExecutionError) {
      return formatToolError(err.message)
    }
    throw err
  }
}
