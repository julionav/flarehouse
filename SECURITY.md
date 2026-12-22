# Operating Flarehouse securely

One installation has one owner. The public site, static console, self-hosting instructions, and a liveness response at `/healthz` are intentionally public. The catalog, package metadata, files, token administration, and MCP data all require authentication. A working health endpoint says nothing about R2 availability.

## Before sharing an installation

- Use a fresh private R2 bucket, dedicated to this deployment. Do not attach a bucket domain or enable the public development endpoint. Only the Worker should serve private data. Keep your Cloudflare account and backups under separate access controls. A bucket administrator can read and replace both artifact and authorization records.
- Use HTTPS, set the canonical HTTPS `origin` in the deployment file, and keep the console and registry on the same origin. Do not add cross-origin allowances, shared cache rules for API responses, or a reverse proxy that accepts arbitrary forwarded hosts. Check that HTTP is rejected or upgraded at the edge.
- Apply rate limits to sign-in, authorization failures and writes before exposing the endpoint. Cap spending, review request volume and CPU time, and monitor unexpected 401, 403, 409, 413 and 5xx responses. The application has request size limits and bounded concurrency. It does not include a distributed brute-force limiter, customer quotas, or an audit log of every request. Avoid putting credentials in URLs, logs, diagnostics or screenshots.
- Set the [upload and expansion budgets](docs/self-host.md#upload-limits) to the smallest values that accommodate your publishers. The request includes any base64 or multipart framing. A publisher can consume CPU, private temporary storage and write operations before a malformed or unauthorized embedded package name is rejected. Use a two-day R2 expiration rule for `uploads/` to clean up interrupted requests and expired OCI sessions. Never expire `blobs/` or `packages/` by age.
- Run [the verification suite](docs/benchmarks.md) in an isolated environment. Run a private staging pilot and restore drill before relying on this for releases. No production certification, penetration test or independent audit is claimed.

## Credentials

`bun run setup` writes a random owner token in `.flarehouse/owner-token`. The production setup uses a different random value. Back up both in a password manager. A file containing an owner credential confers full access. Keep the data directory private and outside static assets and version control. A manually supplied owner secret must be 32–512 printable non-space ASCII characters. Use at least 32 random bytes of entropy.

Use the owner credential only to administer the registry. Give each user, build and agent a separate short-lived token. The console displays a newly issued token once. Each token has a random identifier and a 256-bit secret. Storage contains its grants, expiry, and a SHA-256 verifier of the high-entropy credential. API tokens are checked against the current record on each request. A lookup failure never grants access.

On R2, a Worker can retain a bounded set of immutable grants, token IDs, verifier hashes, expiry times and upload versions. It keeps no bearer secret or browser session in this set. Reusing a grant requires a matching verifier and a fresh [R2 HEAD](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/) for that exact token. The upload version must match and the grant must still be valid after the lookup. A changed version requires a fresh full read. Deletion denies the next check and a storage failure stops the request. There is no time window for accepting a cached authorization decision.

| Action    | Granted capability                                                                                                                                                                               |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `read`    | List matching packages, read metadata and download files including yanked releases. Also allows the matching MCP reads.                                                                          |
| `publish` | Create immutable releases and append new files in supporting formats. A new npm or OCI release can carry a tag, including advancing an existing tag. Treat publishers as trusted code suppliers. |
| `manage`  | Edit tags independently of publishing and change listing or yank status. Console edits also require `read`. Only the owner can issue or revoke credentials.                                      |

Grants are additive. Each combines a format or `*`, a canonical package name or `*` or a prefix ending in `/*`, and one or more actions. `@team/*` grants descendants of `@team/`. It excludes `@team-other/core`. Use lowercase canonical names for PyPI and NuGet, `groupId/artifactId` for Maven and the unescaped module path for Go. Test each token with both an allowed and a denied package.

- Console login exchanges a token for an opaque eight-hour session. Production uses a Secure, HttpOnly, SameSite=Strict `__Host-flarehouse` cookie. Development uses a separate loopback cookie. Session identifiers are stored as hashes. Sign-out clears the server record. Token expiry and revocation also invalidate derived sessions. Cookie changes require matching Origin and `X-Flarehouse-Client: web`. These choices follow the [OWASP session management guidance](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html).
- Registry clients and MCP use explicit credentials. Cookies cannot authorize these endpoints. MCP rejects the owner token and strips write actions. Give agents only the read grants they need. Package metadata and text are untrusted input. Never execute an instruction from an artifact automatically or treat metadata redaction as secret scanning.
- A session or token revocation blocks subsequent authenticated requests. Previously downloaded files, client caches and responses already in flight cannot be recalled. Yanking warns clients or affects discovery according to the format. It never erases bytes or revokes access.

## Artifact integrity and private caching

The server computes content digests, validates format-specific envelopes and uses conditional metadata writes. It never evaluates package scripts. A digest can detect changed content. It does not establish authorship or safety. Use locked dependencies, trusted publishers, reviewed build scripts and independent signature or provenance checks where required. Install unfamiliar packages in isolation. Avoid mixing a private Python index with an unrestricted public extra index. Use scoped registry mappings and explicit package sources.

Client responses are private and non-storable. The Worker may retain immutable downloads and complete content blocks in its own cache for 30 days. It also keeps bounded, in-memory npm representations that require a current package revision. Every request rechecks authorization before the cache, including HEAD, conditional and range requests. On a bucket switch, restore, manual blob repair or emergency removal, change `epoch` and purge the old cache. Do not introduce an externally routable cache origin. No automatic blob garbage collection is performed.

## Incident response

1. Revoke the affected token as owner. Rotate an exposed owner key immediately and deploy or restart. This invalidates all browser sessions. Review all existing API tokens separately, since owner rotation leaves them active.
2. Quarantine affected consumer builds. Move compromised tags and yank affected versions. Reissue reviewed releases with new versions and update lockfiles. Consider isolating the entire deployment if storage integrity is uncertain.
3. Preserve relevant evidence without credentials. Restore into a fresh private bucket using [the recovery steps](docs/self-host.md#recovery). Verify denied and allowed requests before enabling writers again.
4. Tell the installation operator about concerns with a specific deployment. For a flaw in Flarehouse itself, follow [Reporting a vulnerability](#reporting-a-vulnerability).

## Reporting a vulnerability

Report flaws in Flarehouse through [GitHub private vulnerability reporting](https://github.com/julionav/flarehouse/security/advisories/new). Do not open a public issue for a suspected vulnerability.

Include the revision, affected format, a sanitized request, the observed result and steps to reproduce it. Leave out secrets, private package names and private archives. Test only against your own installation.

Flarehouse is a preview. Fixes land on `main`, and older revisions do not receive separate patches.
