import { formats } from '../contract.ts'
import type { McpToolDefinition } from './types.ts'

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const

const FORMAT_SCHEMA = {
  type: 'string',
  enum: [...formats],
  description: 'Artifact format: npm, cargo, pypi, oci, maven, nuget, go, or generic.',
} as const

const NAME_SCHEMA = { type: 'string', description: 'Package name.', minLength: 1, maxLength: 256 } as const
const VERSION_SCHEMA = {
  type: 'string',
  description: 'Exact release version or tag name. Omit to resolve the latest non-yanked release.',
  minLength: 1,
  maxLength: 128,
} as const

export const TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'registry_info',
    title: 'Registry Info',
    description:
      'Inspect supported Flarehouse artifact formats, trusted protocol base URLs, authenticated actor ID, and readable package counts per format.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: 'Registry Info',
      ...READ_ONLY_ANNOTATIONS,
    },
  },
  {
    name: 'list_packages',
    title: 'List Packages',
    description:
      'List packages readable by the current token across one or all eight formats, with optional prefix filtering, sorting, and pagination.',
    inputSchema: {
      type: 'object',
      properties: {
        format: {
          ...FORMAT_SCHEMA,
          description: 'Optional format filter. Omit to list readable packages across all eight formats.',
        },
        prefix: {
          type: 'string',
          description: 'Optional case-insensitive package name prefix filter (max 128 chars).',
          maxLength: 128,
        },
        sort: {
          type: 'string',
          enum: ['name', 'updated', 'releases'],
          description:
            'Sort order: name (default), updated (most recently updated first), or releases (most releases first).',
        },
        limit: {
          type: 'integer',
          description: 'Maximum packages to return (1-200, default 50).',
          minimum: 1,
          maximum: 200,
        },
        offset: {
          type: 'integer',
          description: 'Number of sorted packages to skip for pagination (default 0).',
          minimum: 0,
          maximum: 10000,
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'List Packages',
      ...READ_ONLY_ANNOTATIONS,
    },
  },
  {
    name: 'search_packages',
    title: 'Search Packages',
    description:
      'Search readable packages across one or all eight formats by package name, tags, versions, filenames, and safe release metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query (space-separated terms, max 200 chars).',
          minLength: 1,
          maxLength: 200,
        },
        format: {
          ...FORMAT_SCHEMA,
          description: 'Optional format filter. Omit to search across all eight formats.',
        },
        includeYanked: {
          type: 'boolean',
          description: 'Whether yanked releases participate in version/metadata matching (default false).',
        },
        limit: {
          type: 'integer',
          description: 'Maximum ranked matches to return (1-100, default 25).',
          minimum: 1,
          maximum: 100,
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Search Packages',
      ...READ_ONLY_ANNOTATIONS,
    },
  },
  {
    name: 'get_package',
    title: 'Get Package',
    description:
      'Retrieve detailed metadata for a single package, including tags, latest non-yanked version, normalized dependencies, release summaries, and protocol base URL.',
    inputSchema: {
      type: 'object',
      properties: {
        format: FORMAT_SCHEMA,
        name: {
          type: 'string',
          description:
            'Package name (e.g. @acme/sdk, serde, acme-ml, com.acme/core-lib or com.acme:core-lib, example.com/mod).',
          minLength: 1,
          maxLength: 256,
        },
      },
      required: ['format', 'name'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Get Package',
      ...READ_ONLY_ANNOTATIONS,
    },
  },
  {
    name: 'list_versions',
    title: 'List Versions',
    description:
      'List releases/versions of a package with tags, yanked status, publisher ID, publication timestamps, file counts, byte sizes, and safe metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        format: FORMAT_SCHEMA,
        name: NAME_SCHEMA,
        includeYanked: {
          type: 'boolean',
          description: 'Include yanked versions in the listing (default true).',
        },
        order: {
          type: 'string',
          enum: ['newest', 'oldest'],
          description: 'Publication ordering: newest first (default) or oldest first.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum versions to return (1-200, default 50).',
          minimum: 1,
          maximum: 200,
        },
        offset: {
          type: 'integer',
          description: 'Number of versions to skip for pagination (default 0).',
          minimum: 0,
          maximum: 10000,
        },
      },
      required: ['format', 'name'],
      additionalProperties: false,
    },
    annotations: {
      title: 'List Versions',
      ...READ_ONLY_ANNOTATIONS,
    },
  },
  {
    name: 'list_files',
    title: 'List Files',
    description:
      'List all immutable files in a package version (or tag, or latest release) with sizes, content types, SHA-256 and SRI digests, and protocol download URLs.',
    inputSchema: {
      type: 'object',
      properties: {
        format: FORMAT_SCHEMA,
        name: NAME_SCHEMA,
        version: VERSION_SCHEMA,
      },
      required: ['format', 'name'],
      additionalProperties: false,
    },
    annotations: {
      title: 'List Files',
      ...READ_ONLY_ANNOTATIONS,
    },
  },
  {
    name: 'read_file',
    title: 'Read Text File',
    description:
      'Safely read a bounded UTF-8 text or manifest file (such as package.json, Cargo.toml, go.mod, .pom, .nuspec, OCI manifest, or README) from an authorized release. Rejects binary archives.',
    inputSchema: {
      type: 'object',
      properties: {
        format: FORMAT_SCHEMA,
        name: NAME_SCHEMA,
        version: VERSION_SCHEMA,
        file: {
          type: 'string',
          description: 'Single-segment filename within the release (e.g. manifest, v1.0.0.mod, lib.pom).',
          minLength: 1,
          maxLength: 256,
        },
        maxBytes: {
          type: 'integer',
          description: 'Maximum UTF-8 bytes to read (64-262144, default 65536).',
          minimum: 64,
          maximum: 262144,
        },
      },
      required: ['format', 'name', 'file'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Read Text File',
      ...READ_ONLY_ANNOTATIONS,
    },
  },
  {
    name: 'verify_integrity',
    title: 'Verify Integrity',
    description:
      'Inspect SHA-256 and SRI integrity digests for files in a release, compare against an expected SHA-256/SRI checksum, and optionally stream-verify stored bytes in parallel (up to 16 MiB total) to compute SHA-512 and SHA-1.',
    inputSchema: {
      type: 'object',
      properties: {
        format: FORMAT_SCHEMA,
        name: NAME_SCHEMA,
        version: VERSION_SCHEMA,
        file: {
          type: 'string',
          description:
            'Optional single-segment filename. Omit to inspect (or stream-verify) all files in the release.',
          minLength: 1,
          maxLength: 256,
        },
        expectedSha256: {
          type: 'string',
          description: 'Optional expected digest as 64-char hex, sha256:<hex>, or sha256-<base64> SRI.',
          minLength: 40,
          maxLength: 128,
        },
        verifyContent: {
          type: 'boolean',
          description:
            'If true, downloads authorized file(s) (up to 16 MiB aggregate) to verify actual bytes against stored SHA-256 and also compute SHA-512 (hex + SRI) and SHA-1.',
        },
      },
      required: ['format', 'name'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Verify Integrity',
      ...READ_ONLY_ANNOTATIONS,
    },
  },
  {
    name: 'get_install_instructions',
    title: 'Get Install Instructions',
    description:
      'Generate format-specific configuration snippets and install commands for an authorized package release across all eight formats, always referencing $FLAREHOUSE_TOKEN instead of raw credentials.',
    inputSchema: {
      type: 'object',
      properties: {
        format: FORMAT_SCHEMA,
        name: NAME_SCHEMA,
        version: VERSION_SCHEMA,
        file: {
          type: 'string',
          description: 'Optional specific filename (primarily used for generic format download commands).',
          minLength: 1,
          maxLength: 256,
        },
      },
      required: ['format', 'name'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Get Install Instructions',
      ...READ_ONLY_ANNOTATIONS,
    },
  },
  {
    name: 'compare_versions',
    title: 'Compare Versions',
    description:
      'Compare two versions or tags of a package, reporting file additions/removals/changes by SHA-256, byte size delta, dependency changes, yanked status, and publication timestamps.',
    inputSchema: {
      type: 'object',
      properties: {
        format: FORMAT_SCHEMA,
        name: {
          type: 'string',
          description: 'Package name.',
          minLength: 1,
          maxLength: 256,
        },
        fromVersion: {
          type: 'string',
          description: 'Baseline version or tag name.',
          minLength: 1,
          maxLength: 128,
        },
        toVersion: {
          type: 'string',
          description: 'Target version or tag name. Omit to compare against the latest non-yanked release.',
          minLength: 1,
          maxLength: 128,
        },
      },
      required: ['format', 'name', 'fromVersion'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Compare Versions',
      ...READ_ONLY_ANNOTATIONS,
    },
  },
  {
    name: 'resolve_dependencies',
    title: 'Resolve Dependencies',
    description:
      'Batch-resolve up to 50 package references ({format, name, version?}) across any mix of formats in parallel, returning resolved versions, yanked status, SHA-256/SRI digests, and download URLs with per-item read grant enforcement.',
    inputSchema: {
      type: 'object',
      properties: {
        dependencies: {
          type: 'array',
          description: 'List of 1-50 dependency specifications to resolve in parallel.',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              format: FORMAT_SCHEMA,
              name: { type: 'string', minLength: 1, maxLength: 256 },
              version: { type: 'string', minLength: 1, maxLength: 128 },
            },
            required: ['format', 'name'],
            additionalProperties: false,
          },
        },
      },
      required: ['dependencies'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Resolve Dependencies',
      ...READ_ONLY_ANNOTATIONS,
    },
  },
]
