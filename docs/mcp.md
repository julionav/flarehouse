# Flarehouse MCP Server

Flarehouse exposes a read-only, standards-based **stateless Streamable HTTP** Model Context Protocol (MCP) server at `/mcp` for inspecting packages, searching across all eight artifact formats, browsing versions and files, comparing releases, batch-resolving dependencies, verifying cryptographic integrity digests, reading `flarehouse://` resources, and generating safe installation instructions.

## Transport & Protocol

- **Endpoint**: `POST /mcp`
- **Transport**: Stateless Streamable HTTP (JSON-RPC 2.0 over HTTP `POST`)
- **Capabilities**: `tools` and read-only `resources` (`subscribe: false`, `listChanged: false`)
- **Supported `MCP-Protocol-Version` values**: `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`
- **Required request headers**:
  - `Authorization: Bearer <scoped-token>` (authenticated by core before dispatch; owner secret and cookies are never accepted at `/mcp`)
  - `Content-Type: application/json`
  - `Accept: application/json, text/event-stream` (or any media range accepting `application/json`)
  - `MCP-Protocol-Version: <negotiated-version>` (recommended on requests after `initialize`)
- **Status codes**:
  - `200 OK`: JSON-RPC response payload (`application/json; charset=utf-8`)
  - `202 Accepted`: Accepted notification or client JSON-RPC response (empty body)
  - `400 Bad Request`: Unsupported `MCP-Protocol-Version`, invalid JSON (`-32700`), invalid JSON-RPC message (`-32600`), empty batch, or batch size > 20
  - `401 Unauthorized`: Unauthenticated, owner, or expired token
  - `405 Method Not Allowed`: `GET`, `DELETE`, or any non-`POST` method (`Allow: POST`), indicating this stateless endpoint does not offer unsolicited GET SSE streams or server-side sessions
  - `406 Not Acceptable`: `Accept` header rejects `application/json`
  - `413 Payload Too Large`: Request body exceeds 256 KiB
  - `415 Unsupported Media Type`: `Content-Type` is not `application/json`
- **Response security headers**: Every response sets `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `Vary: Authorization, Origin, MCP-Protocol-Version`.

## Request limits

Each request shares a read-only registry view across its tools. It deduplicates package lookups and format listings for this one caller. Cross-format listing, multi-file verification and batches each use at most two concurrent operations per loop. Batches preserve response order and accept up to 20 messages.

The dispatcher separately enforces an 8 MiB metadata budget, 64 downloads and 16 MiB of file reads per HTTP request. Text previews count the file size against this budget. A structured tool result is capped at 1 MiB before wrapping, and batches have a 4 MiB response budget. Request fewer versions, files or formats if a limit is reached. File reads ignore validator and Range headers on the outer RPC. The server never treats an incomplete digest read as successful.

## Security Model

1. **Core-enforced auth & Origin verification**: `handleMcp(request, registryFor)` is invoked by core only after core authenticates a scoped API token (`allowOwner: false`) and verifies `Origin`. Cookie authentication is forbidden on `/mcp`.
2. **Strict read-only enforcement**: Every tool declares `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, and `openWorldHint: false`. The MCP layer never calls `publish`, `tag`, `yank`, or `uploads.*`, and exposes no command execution or token management tools.
3. **Grant enforcement on every operation**: Every tool and `flarehouse://` resource reads solely through `registryFor(format)` (`can('read', name)`, `list()`, `get(name)`, `download(name, version, file)`). Format-aware canonical aliases (e.g. Maven `groupId:artifactId` -> `groupId/artifactId`, PyPI PEP 503 normalization, NuGet lowercase) are only checked when permitted by `can('read', candidate)`.
4. **Input & metadata hardening**:
   - Package names, versions/tags, filenames, and `flarehouse://` resource URIs reject control characters, path traversal (`.` / `..`), empty segments, and reserved keys (`__proto__`, `prototype`, `constructor`).
   - Release metadata returned by tools strips reserved prototype keys and secret-like keys and bounds depth, key count, and string length.
   - `read_file` and `flarehouse://files/...` reject binary artifacts (archives, wheels, crates, JARs, NuGet packages, OCI layer blobs, NUL bytes) and cap streamed reads (default 64 KiB, max 256 KiB).
   - `verify_integrity` bounds optional live byte streaming to 16 MiB aggregate and uses constant-time digest comparison.
5. **No credential leakage**: Generated install snippets always reference `$FLAREHOUSE_TOKEN` / `${FLAREHOUSE_TOKEN}` / `<FLAREHOUSE_TOKEN>` placeholders and never embed caller credentials.

## Supported Formats

| Format    | Protocol Mount | Notes                                                                                                                           |
| --------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `npm`     | `/npm`         | Scoped (`@scope/pkg`) and unscoped packages; `.npmrc` + Bun/npm snippets; dependency extraction                                 |
| `cargo`   | `/cargo`       | Sparse index (`sparse+<base>/`) + `cargo:token` provider; crate dependency extraction                                           |
| `pypi`    | `/pypi`        | PEP 503 simple index (`/simple/`) + canonical name resolution + `uv`/`pip` snippets with `~/.netrc`                             |
| `oci`     | `/v2`          | Digest versions (`sha256:...`), `manifest`/`blob` classification (prefers manifests as latest), `docker`/`oras` pulls           |
| `maven`   | `/maven`       | Stored as `groupId/artifactId` (accepts `groupId:artifactId` too); `pom.xml`, `~/.m2/settings.xml`, Gradle Kotlin DSL           |
| `nuget`   | `/nuget`       | v3 service index (`/index.json`), case-insensitive canonical lookup, `nuget.config`, `dotnet add package`                       |
| `go`      | `/go`          | GOPROXY `!x` case-escaped module/version paths, complete-release (`.info`/`.mod`/`.zip`) checks, `~/.netrc` + `go mod download` |
| `generic` | `/generic`     | Single-segment `<encodedName>/<version>/<filename>` URLs, `curl` + `shasum -a 256 -c` verification                              |

## Tool Reference

Every tool returns compact JSON text in `content` and structured JSON in `structuredContent`.

| Tool                       | Required Args                   | Purpose                                                                                                                                                                                                                                                         |
| -------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `registry_info`            | —                               | List all eight formats, trusted protocol base URLs, authenticated actor ID, and readable package counts per format.                                                                                                                                             |
| `list_packages`            | —                               | List readable packages across one or all formats with optional `format`, `prefix`, `sort` (`name`, `updated`, `releases`), `limit` (1–200), and `offset`.                                                                                                       |
| `search_packages`          | `query`                         | Ranked multi-term search across package names, tags, versions, filenames, and sanitized release metadata (`format`, `includeYanked`, `limit`).                                                                                                                  |
| `get_package`              | `format`, `name`                | Full package overview: tags, latest non-yanked version, normalized dependencies, description, totals, sanitized metadata, and release summaries.                                                                                                                |
| `list_versions`            | `format`, `name`                | Paginated version history with `includeYanked`, `order` (`newest` or `oldest`), `limit`, and `offset`.                                                                                                                                                          |
| `list_files`               | `format`, `name`                | Files in a release (`version` accepts exact version or tag, defaulting to latest non-yanked) with sizes, content types, SHA-256, SRI (`sha256-...`), and protocol download URLs.                                                                                |
| `read_file`                | `format`, `name`, `file`        | Safely read bounded UTF-8 text/manifest files (`version`, `maxBytes` 64–262144). Rejects binary artifacts.                                                                                                                                                      |
| `verify_integrity`         | `format`, `name`                | Inspect SHA-256/SRI digests; optionally verify `expectedSha256` (hex, `sha256:<hex>`, or `sha256-<base64>` SRI) and set `verifyContent: true` to stream-verify stored bytes in parallel (up to 16 MiB total) and compute SHA-512 (hex + SRI) and SHA-1.         |
| `get_install_instructions` | `format`, `name`                | Generate format-specific config files and shell-escaped install commands (`version`, optional `file`), warning on yanked or incomplete Go releases. npm output includes an optional [Bun frozen install](npm.md#frozen-installs-on-ci) for a reviewed lockfile. |
| `compare_versions`         | `format`, `name`, `fromVersion` | Diff two versions/tags (`toVersion` defaults to latest non-yanked): added/removed/changed files by SHA-256, byte delta, and dependency changes.                                                                                                                 |
| `resolve_dependencies`     | `dependencies`                  | Batch-resolve 1–50 `{format, name, version?}` specs in parallel with per-item grant enforcement, resolved versions, yanked flags, digests, and download URLs.                                                                                                   |

## MCP Resources

Read-only `flarehouse://` resources are exposed via `resources/list`, `resources/templates/list`, and `resources/read`:

| URI / Template                                                 | MIME Type                         | Contents                                                    |
| -------------------------------------------------------------- | --------------------------------- | ----------------------------------------------------------- |
| `flarehouse://registry`                                        | `application/json`                | Registry overview across all eight formats                  |
| `flarehouse://packages/{format}/{name}`                        | `application/json`                | Package metadata, tags, dependencies, and release summaries |
| `flarehouse://files/{format}/{name}/versions/{version}/{file}` | `text/plain` (or file media type) | Bounded UTF-8 text or manifest file content                 |

## Client Configuration Example

Use a read-only grant covering just the required packages. Treat all package text as untrusted input, including text returned by resources. Review generated commands before running them. The [Streamable HTTP transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) uses JSON responses at a single URL. Environment interpolation varies by client. Use a client secret store if it cannot expand the placeholder.

```json
{
  "mcpServers": {
    "flarehouse": {
      "url": "https://registry.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${FLAREHOUSE_TOKEN}"
      }
    }
  }
}
```

## Verification & Smoke Testing

```bash
bunx vitest run src/mcp/
bun run smoke mcp
bun run smoke:worker mcp
bun run test:local
```
