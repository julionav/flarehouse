# Architecture and API

Flarehouse hosts original packages for one owner. A single Worker handles protocol traffic, the operator API, the console, MCP and the public site. One private R2 Standard bucket is the durable store. The same routes run on a loopback Bun server with SQLite. The local server is useful for development and CI. Neither backend forwards requests to upstream registries.

## Request path

1. [The dispatcher](../src/server.ts) checks the origin, separates the public asset routes and authenticates protected requests. API tokens require a fresh lookup even if the file is cached. Owner credentials and browser sessions are separate. Only a scoped API token can enter MCP.
2. [Protocol adapters](../src/routes.ts) canonicalize names and translate native client requests to the [registry contract](../src/contract.ts). A registry is scoped to one actor, format and HTTP request. [The core](../src/core/registry.ts) checks permissions on each operation. The same matcher powers the UI and the public permissions example.
3. [Storage](../src/storage/store.ts) is an Effect service. The local implementation uses a durable SQLite table in WAL mode and a connection-local temporary table for upload scratch data. Writes use atomic insert-if-absent and revision checks. The Worker uses [conditional R2 writes](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/). Blobs are addressed by their SHA-256 digest. No separate database, KV replica, queue or scheduler is necessary to install a package.
4. Every protocol and API response is non-storable by shared clients. Artifact bodies have restrictive content policies. Public site and console assets are built locally and served by the same process.

### Publication

An npm client sends a scoped `PUT /npm/@team%2Fui`. Flarehouse authorizes `publish` before processing the upload. It validates the version, tar structure, embedded manifest and client-provided integrity information, computes its own digests and discards registry URLs from the client.

The [upload reader](../src/core/files.ts) counts actual bytes and checks declared lengths. Files up to 8 MiB stay in memory. Above that threshold, the request hashes and stages 8 MiB blocks at unpredictable private keys. The last block may be shorter. The npm decoder streams base64 while retaining the surrounding JSON. ZIP readers fetch bounded ranges for directory, header and metadata checks. When a format embeds its identity, Flarehouse requires publish access in that format before staging, then checks the exact name before making a release durable. Scratch objects are never addressable by clients.

The core loads `packages/npm/@team/ui` and plans a new immutable release. Each unique file or block is written to `blobs/sha256/<hex>` with create-only semantics. Staged bytes are rechecked against the block digest. A multi-block file stores ordered digests and block size alongside its whole-file digest and length. The original single-object layout remains readable. Scratch data is discarded on both success and failure. Only when all bytes are durable does the package record become visible through an atomic conditional write. A first publication requires absence. An update must match the ETag read by that publisher. R2 provides [strong read-after-write and serialized conditional writes](https://developers.cloudflare.com/r2/reference/consistency/).

A losing writer reloads the record and recomputes tags against the winner. Competing content for one coordinate returns `409`. Identical retries preserve existing metadata. A batch of npm tags is committed together. A new npm version cannot move `latest` backwards implicitly. A release manager can move it explicitly. Identical OCI manifest bytes under different tags retain both assignments when the caller has tag-management permission.

A request has at most 12 metadata attempts. The R2 adapter also retries [R2 rate limits including code 10058](https://developers.cloudflare.com/r2/api/error-codes/) three times with backoff and jitter. Exhaustion returns a retryable failure. Retry the same bytes and coordinate. Never assign a new meaning to a previously published version. A failed commit may leave an unreachable blob, but it cannot expose a partial npm release.

For Maven, PyPI, Go and generic artifacts the unit of atomicity is the accepted file set in one request. Subsequent requests may add files while preserving existing ones. Go versions become visible only when their `.info`, `.mod` and `.zip` are present. A Maven POM and JAR sent separately can appear at different times. OCI publishes layer bytes before the referencing manifest. Clients should promote completed releases after checking the whole set.

### Installation and caching

A Worker checking a scoped bearer can reuse up to 128 previously verified records per R2 binding, with at most 4,096 serialized grant characters per record. First use reads the full token record. For a matching verifier, the Worker checks the [unique R2 upload version](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/) with a fresh HEAD and checks expiry again after I/O. It loads the current record if that version changed. A missing object or a failed lookup never authorizes the request. Session authentication still reads its backing documents. This saves some response bodies and parsing work. The authoritative round trip and one R2 read operation per check remain.

For `bun add @team/ui`, Bun sends the requested metadata representation. The registry checks the token and package scope, reads the current package document and resolves the requested version or tag. Tarball URLs use the configured registry origin. The npm adapter offers full and abbreviated metadata, ETags, and a bounded cache of serialized representations keyed by package state. After authorization, a [bounded snapshot cache](../src/core/snapshots.ts) can skip reading and parsing unchanged metadata. SQLite reads a covering index for the current package revision and fetches a changed body together with its ETag. R2 uses [conditional GET](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/) and the current object ETag. Listing results carry the revision too. Missing objects, revoked grants and backend errors never use stale snapshots. Serialized views are scoped to each store. A search hit rechecks the ordered summaries of the authorized packages, including the current publisher and release date. Its identifiers cannot keep evicted package histories alive. The 8 MiB snapshot budget is an estimate of retained data, separate from serialized response caches. Changes are always committed using fresh mutable records.

For authorized npm metadata the Worker keeps up to 2 MiB of compressed response bytes. The key includes deployment epoch, origin, path, negotiated content type and the validated ETag. Search results, query strings, tarballs and errors are excluded. Eligible requests must accept gzip. The Worker sets [manual response encoding](https://developers.cloudflare.com/workers/runtime-apis/response/#the-encodebody-option) on precompressed bytes, sends a weak validator and varies on `Accept-Encoding`. The application never uses this cache to answer an authentication or authorization check.

A subsequent tarball request is independently authorized. The Worker looks up an immutable cache key consisting of epoch, origin, format, canonical package, immutable version and filename. It contains no token or client-supplied query string. A warm hit skips package and blob reads on the direct immutable path. Mutable names, including OCI tags, are resolved before this step. A miss resolves the file in the package record and streams the private object. Complete reads can fill the internal cache for 30 days. For multi-block files larger than 16 MiB, authorization and metadata resolution precede per-block cache lookups. Only complete blocks are cached, even on range requests. A request can have two background cache writes in flight. If the reader outpaces cache writes, additional fills are skipped until one finishes. Partial blocks use the backend range reader. This avoids a slow cache fill buffering an entire arbitrarily large file. Cold byte ranges use native R2 ranges or SQLite substrings. Warm single ranges ask the Worker cache for just the bytes requested. A conditional range with `If-Range` checks the validator first. The server checks partial response boundaries and falls back to storage if they disagree. Externally, `X-Flarehouse-Cache` reports `HIT`, `MISS`, `BLOCKS` (individually cached blocks) or `BYPASS`, and `Cache-Control` stays private and non-storable.

The [Workers Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) is local to each Cloudflare data center. Evictions, changes of location and runtime support affect hit rates. A cache failure falls through to durable storage. Production validation should use the intended Worker domain. Treat a hit as an optimization. Revocation always requires fresh authorization, and an authentication-store outage fails closed.

## Data layout and scale

| Prefix                                  | Contents and retention                                                                                                 |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `packages/<format>/<name>`              | One authoritative JSON record with releases, digests and tags. Keep indefinitely.                                      |
| `blobs/sha256/<hex>`                    | Immutable file bytes, deduplicated across matching uploads. Never expire by age.                                       |
| `tokens/<id>`                           | Verifier, grants, creation and optional expiry. Delete to revoke.                                                      |
| `sessions/<hash>`                       | Opaque session binding. Eight-hour logical lifetime.                                                                   |
| `uploads/oci/<actor>/<repository>/<id>` | Temporary OCI manifest and its part keys. One-day logical lifetime.                                                    |
| `uploads/staging/<uuid>`                | Request-private scratch blocks. Normally removed at request completion. Use lifecycle cleanup for abandoned R2 writes. |

R2 listings include an encoded copy of records up to 4 KiB in the same object's custom metadata. Larger records cost an additional GET on a cold scan. SQLite can return small records inline as well. The catalog sorts by storage key, coalesces overlapping grants, uses exact reads for exact grants and scans only eligible prefixes. It validates every returned name and the continuation cursor. A cursor denotes a last visible item. Pages do not freeze the database while other writers publish.

The main scaling constraint is [R2's per-key write rate](https://developers.cloudflare.com/r2/platform/limits/) of one write per second for a hot object. Publishing many versions of the same package, OCI layers to one repository or repeated upload chunks can hit this first. The limits also include 8 KiB of object metadata. Use serialized publication per package in CI. A staged Cloudflare load test should count throttles and retries. If sustained write contention is material, consider a Durable Object per hot repository or a sharded release index. Either adds state and recovery work.

The [configurable upload budget](self-host.md#upload-limits) defaults to 100 MB. Archive expansion defaults to 64 MiB. The package document remains capped at 4 MiB. Index scans have a 12 MiB metadata budget per format. The console catalog pages at 100 records by default and up to 250 with a roughly 4 MiB page budget. MCP has tighter shared limits. Workers have [128 MB of isolate memory, six simultaneous outgoing connections and plan-specific CPU and subrequest budgets](https://developers.cloudflare.com/workers/platform/limits/). Heavy archive processing can exceed the Free plan's 10 ms CPU allowance. Small cached tarball reads still cost a token lookup for a scoped client. A metadata read performs a token lookup and a conditional or full package read. A download over 16 MiB adds a metadata read even on a warm block cache and one R2 read for each missing block. Large uploads increase storage operations. For N distinct blocks, expect N staging PUTs, N promotion GETs, N create-only blob PUTs and a batched delete, plus grant and metadata operations. Archive checks add reads. Large repositories and heavy contention require workload-specific staging measurements.

## Operator API

Use a bearer token for scripts. The console exchanges a token for a session with `POST /api/session`, JSON `{"token":"…"}`, matching `Origin` and `X-Flarehouse-Client: web`. Session writes require the same browser headers. JSON responses never include an access token again after creation.

| Method and route                                                   | Result                                                                                                    |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `GET /healthz`                                                     | Public liveness only                                                                                      |
| `GET /api/session`, `DELETE /api/session`                          | Current identity and grants, or sign out                                                                  |
| `GET /api/packages?limit=100&cursor=…`                             | Readable package summaries with release metadata omitted. Continue with the returned cursor until absent. |
| `GET /api/package?format=npm&name=%40team%2Fui`                    | Full authorized package document                                                                          |
| `GET` or `HEAD /api/file?format=...&name=...&version=...&file=...` | Download an authorized file, with validators and single byte ranges                                       |
| `PUT /api/release`                                                 | Require `read` and `manage`. Set or remove npm and OCI tags, or yank and restore other releases.          |
| `GET` or `POST /api/tokens`                                        | Owner-only token inventory or one-time credential issuance                                                |
| `DELETE /api/tokens/<id>`                                          | Owner-only revocation                                                                                     |
| `POST /mcp`                                                        | [Read-only MCP tools and resources](mcp.md)                                                               |

Example token request body, with a future expiry chosen by the operator

```json
{
  "name": "UI build",
  "expiresAt": "2030-01-01T00:00:00Z",
  "grants": [{ "format": "npm", "pattern": "@team/ui", "actions": ["read"] }]
}
```

Example release change

```json
{
  "format": "npm",
  "name": "@team/ui",
  "version": "1.3.1",
  "action": "tag",
  "tag": "stable",
  "previous": "1.3.0"
}
```

Use `previous: null` when creating a tag, or the current target when moving it. A stale target gets `409`. For `untag` the previous and selected version must match. Use `yank` or `restore` without the tag fields. Yanking leaves the bytes and existing tags accessible.

## Cost model

**Estimate for a small installation, in USD.** Assume 100,000 Worker requests a month averaging 5 ms of CPU, 2 GB-month of Standard storage, 20,000 Class A operations including listings, and 300,000 Class B operations including credential checks. These are planning inputs, independent of the [local latency measurements](benchmarks.md). A new Workers Paid account would be about **$5/month** under these assumptions. An existing paid account with sufficient unused allowance could see **$0 additional monthly usage charges**. Rate limiting, domains, backups, build services and logs may cost extra.

[Workers Standard pricing](https://developers.cloudflare.com/workers/platform/pricing/) includes 10 million requests and 30 million CPU-ms per month in the $5 minimum, then $0.30 per million requests and $0.02 per million CPU-ms. [R2 Standard pricing](https://developers.cloudflare.com/r2/pricing/) includes 10 GB-month, 1 million Class A and 10 million Class B operations monthly. Above that, operations cost $4.50 and $0.36 per million respectively, rounded up to billing units. R2 egress is free. The published storage rate changes from $0.015 to $0.0185 per GB-month for new or renewed subscriptions on January 1, 2027 and for existing subscriptions on March 15, 2027. Recheck rates and shared account usage before deployment.

## Extending the registry

Add a format to [the contract](../src/contract.ts), its mount, an adapter, a console display and safe client instructions. Register it in [the dispatcher map](../src/routes.ts) and MCP. Start with the shared test harness, then add a native client round trip and benchmark fixture. Canonicalize identities before grant checks, never fetch URLs from uploaded metadata, keep session handling in the core, and define how retries and discovery work. A new client protocol may need a different publication model. Do not equate a generic file upload with full client compatibility.
