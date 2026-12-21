# npm Protocol Adapter

Flarehouse's npm protocol adapter lives under [`src/protocols/npm/`](../src/protocols/npm/) and is mounted at `/npm`. It implements the `Adapter` contract in [`src/contract.ts`](../src/contract.ts) using only Web Platform APIs (`Request`, `Response`, `Headers`, `URL`, `TextEncoder`, `TextDecoder`, `DecompressionStream`, `Uint8Array.fromBase64`, `crypto.subtle`) plus `effect` and `semver`, making it compatible with both Cloudflare Workers and Bun.

## Supported Endpoints

All paths below are relative to the `/npm` mount (`registry.path`). Both scoped (`@scope/name`, `@scope%2fname`, `@scope%2Fname`, `%40scope%2fname`) and unscoped (`name`) package paths are supported.

| Method          | Path                                | Required Grant    | Description                                                                                                                                                        |
| --------------- | ----------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET`, `HEAD`   | `/`                                 | authenticated     | Registry health / root JSON `{ ok: true, registry: 'flarehouse' }`.                                                                                                |
| `GET`, `HEAD`   | `/-/ping`                           | authenticated     | Standard `npm ping` endpoint (`200 {}`).                                                                                                                           |
| `GET`, `HEAD`   | `/-/whoami`                         | authenticated     | Returns `{ username: registry.actor }` (token ID or owner; never reveals secrets).                                                                                 |
| `GET`, `HEAD`   | `/-/v1/search`                      | `read` (filtered) | Searches read-accessible packages (`text`, `size`, `from`).                                                                                                        |
| `GET`, `HEAD`   | `/<pkg>`                            | `read`            | Package metadata (packument). Negotiates full vs abbreviated (`install-v1`) via `Accept`, with `ETag` / `If-None-Match` (`304`) and `Vary: Accept, Authorization`. |
| `GET`, `HEAD`   | `/<pkg>/<version-or-tag>`           | `read`            | Single version manifest resolved by exact canonical semver or dist-tag name, with `ETag` / `304`.                                                                  |
| `GET`, `HEAD`   | `/<pkg>/-/<unscoped>-<version>.tgz` | `read`            | Immutable tarball download delegated directly to `registry.download` (supports `ETag`, `Range`, `HEAD`).                                                           |
| `PUT`           | `/<pkg>`                            | `publish`         | Publishes a single immutable version and validates its gzip/tarball, `package.json`, integrity hashes, and optional `dist-tags`.                                   |
| `GET`, `HEAD`   | `/-/package/<pkg>/dist-tags`        | `read`            | Lists package `dist-tags`.                                                                                                                                         |
| `PUT`           | `/-/package/<pkg>/dist-tags/<tag>`  | `manage`          | Sets `<tag>` to a canonical semver version (JSON string body, e.g. `"1.0.0"`).                                                                                     |
| `DELETE`        | `/-/package/<pkg>/dist-tags/<tag>`  | `manage`          | Deletes `<tag>`.                                                                                                                                                   |
| `POST`          | `/-/package/<pkg>/dist-tags`        | `manage`          | Bulk-sets multiple dist-tags from a `{ [tag]: version }` JSON object.                                                                                              |
| `PUT`, `DELETE` | `/<pkg>/-rev/<rev>`                 | —                 | Rejected with `405 Method Not Allowed` (published versions are immutable).                                                                                         |

## Metadata Negotiation (`install-v1` vs Full)

- When the `Accept` header prefers `application/vnd.npm.install-v1+json` over `application/json` (RFC 9110 `q`-value parsing — the default for both `npm install` and `bun install`), the adapter responds with `Content-Type: application/vnd.npm.install-v1+json; charset=utf-8` containing `name`, `modified`, `dist-tags`, and abbreviated per-version manifests (`name`, `version`, `dist`, `dependencies`, `acceptDependencies`, `optionalDependencies`, `peerDependencies`, `peerDependenciesMeta`, `bundleDependencies`, `bundledDependencies`, `bin`, `directories`, `engines`, `os`, `cpu`, `libc`, `_hasShrinkwrap`, `hasInstallScript`, `funding`, and `deprecated`).
- Otherwise it responds with `Content-Type: application/json; charset=utf-8` containing the full packument (`_id`, `name`, `dist-tags`, `versions`, `time.created`, `time.modified`, `time.<version>`, `readme`, `readmeFilename`, `description`, `license`, `keywords`, `homepage`, `repository`, `bugs`, `author`, `contributors`, `maintainers`).
- Both forms set `Cache-Control: private, no-store` and vary by authorization and representation. The core revalidates the current grant and storage revision before a serialized view can be reused. A matching `If-None-Match` returns `304`. A Worker can reuse gzip for non-search metadata from 64 KiB through 4 MiB. Compressed responses vary by `Accept-Encoding` and use a weak validator for the same logical content. The client can request identity encoding.
- Full packuments lift `readme` / `readmeFilename` to the top level without duplicating them inside every `versions[v]` entry (matching `registry.npmjs.org`); single-version `GET /<pkg>/<version-or-tag>` retains `readme`.
- `dist.tarball` is always synthesized from the trusted `registry.base` (never from client-supplied publish payloads):
  - Scoped: `<base>/@<scope>/<unscoped>/-/<unscoped>-<version>.tgz`
  - Unscoped: `<base>/<unscoped>/-/<unscoped>-<version>.tgz`
- Yanked releases (`Release.yanked === true`) automatically emit a `deprecated` warning string in both full and `install-v1` packuments.

## Security & Validation

- **Grant checks before body reads:** `PUT /<pkg>` checks `registry.require('publish', name)` and dist-tag mutations check `registry.require('manage', name)` before reading or parsing request bodies. `read`, `publish`, and `manage` are kept independent (a publish-only CI token does not need `read`).
- **Strict URL and naming rules:** Single-pass percent decoding; rejects double-encoding (`%252f`), malformed `%` escapes, null bytes, backslashes, `..`, uppercase package names, `node_modules`/`favicon.ico`, names > 214 chars, non-canonical semver (`v1.0.0`, whitespace, leading zeroes), and dist-tags that parse as valid semver ranges (`1.0.0`, `v1`, `^1.0.0`, `*`).
- **Prototype-pollution defense:** Rejects `__proto__`, `prototype`, and `constructor` in URL segments, package names, tags, versions, publish JSON bodies, and extracted tarball `package.json` files.
- A publish request has a [configurable 100 MB default](self-host.md#upload-limits), including JSON and base64. Known bodies up to 2 MiB use a bounded JSON reader. Larger or streamed bodies decode the one attachment incrementally while retaining bounded metadata. The README cap is 524,288 characters.
- A streaming gzip and tar validator checks header checksums, paths, links and the identity in `package.json`. It detects `binding.gyp` and `npm-shrinkwrap.json`. It stops after 10,000 entries or the configured decompressed byte budget, which defaults to 64 MiB including headers and padding.
- Flarehouse computes `dist.shasum` (SHA-1 for npm compatibility), `dist.integrity` (SHA-512 SRI) and a full-file SHA-256 over the compressed tarball. It checks client-provided digests and attachment length before committing. Larger files are hashed incrementally.
- **Immutability, idempotency & atomic tags:** Stored tarball filenames are single-segment (`<unscoped>-<version>.tgz`). Re-publishing the exact same version with identical bytes is idempotent (safe for retries), while publishing the same version with different bytes fails with `409 Conflict`. Publish-time `dist-tags` must reference the version being published and are merged atomically via `Publication.tags(current)` without deleting existing tags or regressing `latest` when publishing an older semver release. Unpublish and attachmentless mutation PUTs return `405 Method Not Allowed`.

## Client configuration

For the private `@team` scope use a project-local `.npmrc`. Replace the example origin, including the auth line. Inject a scoped access token as `FLAREHOUSE_TOKEN`.

```ini
@team:registry=https://registry.example.com/npm/
//registry.example.com/npm/:_authToken=${FLAREHOUSE_TOKEN}
```

This limits registry routing to the private scope, and limits token use to the matching registry host and path. In a package prepared for private publication, inspect `npm pack --dry-run --ignore-scripts` and check the publish destination. Remove any package-level setting pointing to the public registry. Publishing to Flarehouse does not require public npm access.

```sh
npm publish --ignore-scripts --registry=https://registry.example.com/npm/
npm dist-tag ls @team/ui --registry=https://registry.example.com/npm/
```

Use a separate install token in the consumer. Run `bun add @team/ui@1.2.3` or `npm install @team/ui@1.2.3` and review the resolved host and integrity in the lockfile. A new version may carry its own publish-time tags. Independent tag changes require `manage`. Bulk updates are atomic, and the console refuses stale tag edits.

If you deliberately use a private default registry plus a public scope, npm 10 can [rewrite registry.npmjs.org archive URLs](https://docs.npmjs.com/cli/v10/using-npm/config/#replace-registry-host) to the private default. For reviewed lockfiles with explicit public and private sources, test `NPM_CONFIG_REPLACE_REGISTRY_HOST=never` on that command. Keep tokens scoped to the private host and path. Prefer the private-scope configuration above for products. `bun run test:routing` checks credential routing against two isolated loopback servers.

### Frozen installs on CI

With an existing reviewed `bun.lock` and scoped `.npmrc`, a Bun 1.5+ runner can try multiple network addresses immediately. This is useful where the first connection stalls, particularly on dual-stack networks. The [Bun DNS documentation](https://bun.com/docs/runtime/networking/dns) explains the default delay and the additional connection attempts. The following POSIX command affects one process. It leaves the registry, certificate checks, package integrity and authentication unchanged.

```sh
BUN_CONFIG_CONNECT_ATTEMPT_DELAY_MS=0 bun install --frozen-lockfile --ignore-scripts
```

The console and MCP include this option in npm install instructions. Compare both modes on the intended runner. An already warm Bun package cache may need no network traffic. Keep caches private to trusted jobs, and review any packages that require build scripts separately. For npm, use `npm ci --ignore-scripts` with a reviewed `package-lock.json`. The [live benchmark](locked-installs.md) covers both clients.

## Verification

Run `bun run smoke npm` and `bun run smoke:worker npm`. Both use temporary registries, isolated npm and Bun configurations, and a throwaway scope. They exercise publishing, discovery, dist-tags, installation and lockfiles. `bun run bench:installs` measures a synthetic eight-package frozen install with both clients.

## Known Limitations

- **Unpublish and deprecate via npm CLI:** Published versions are immutable in Flarehouse; `npm unpublish` (`DELETE`/`PUT` `/-rev/...`) and attachmentless `PUT` (`npm deprecate`) return `405 Method Not Allowed`. Use Flarehouse's yank API/console (`Registry.yank`) to flag versions as deprecated, and `npm dist-tag` to move tags.
- **Security audit endpoints:** `/-/npm/v1/security/audits*` returns `404`; `npm install` handles this gracefully (or pass `--no-audit`).
- **Tarball compression format:** Only gzipped POSIX ustar / PAX / GNU tarballs (`.tgz`) with a single top-level directory containing `package.json` are accepted.
