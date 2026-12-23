<img src="assets/icon.svg" width="60" height="60" alt="">

# Flarehouse

Flarehouse is a self-hosted private package registry. Run it on **Cloudflare Workers with a private R2 bucket**, on **Bun with SQLite**, or as a standalone native **Blood** server (`blood/`, SQLite). One owner controls each installation. Developers, build jobs, and AI agents use separate tokens scoped by format, package name, action, and expiry.

The console at `/app/` lists readable packages, versions, tags, checksums, and install commands. Authorized maintainers can move tags or yank and restore releases. The owner can issue and revoke credentials. The [MCP server](docs/mcp.md) at `/mcp` gives agents read-only tools and resources. The public home page includes client examples, a permissions simulator, and a **Copy self-host prompt** button.

## Run locally

Use Bun 1.4.4+ and Node 22.12+.

```sh
git clone https://github.com/julionav/flarehouse.git
cd flarehouse
bun install --frozen-lockfile
bun run setup
bun run dev
```

Open [the console](http://127.0.0.1:8787/app/) and sign in with the secret from `.flarehouse/owner-token`. Setup preserves existing credentials. Create a short-lived token for your client. Keep secrets in your secret manager and out of shell history, screenshots, and source control.

For production read [Self-host Flarehouse](docs/self-host.md) and [Security](SECURITY.md). You can also [give these instructions to a coding agent](public/self-host.txt). The local database and the Cloudflare bucket are independent. Nothing is deployed by the local setup or build.

## Use npm or Bun

For an install token, choose `npm`, pattern `@team/*` and action `read`. For a release job create a separate token with `read` and `publish`. Set `FLAREHOUSE_TOKEN` with your secret manager and put this in the project's `.npmrc`, replacing the scope and registry origin as needed.

```ini
@team:registry=http://127.0.0.1:8787/npm/
//127.0.0.1:8787/npm/:_authToken=${FLAREHOUSE_TOKEN}
```

From a disposable, publishable `@team/ui` package, use `npm publish --registry=http://127.0.0.1:8787/npm/ --ignore-scripts`. In a consumer with the same scope configuration, run `bun add @team/ui` or `npm install @team/ui`. Use HTTPS outside loopback. Public dependencies continue to use your public registry. **For a self-contained example without your own package, run `bun run smoke npm`.**

For Bun 1.5+ on a build machine where one network route stalls, try this after reviewing and committing `bun.lock`. The setting applies to this command only. It races network addresses and leaves authentication and integrity checks in place.

```sh
BUN_CONFIG_CONNECT_ATTEMPT_DELAY_MS=0 bun install --frozen-lockfile --ignore-scripts
```

See [the live comparison](docs/locked-installs.md) for both registries with and without the setting. Keep the standard command on networks where it performs better.

## Supported formats

| Format                     | Endpoint                            | Hosted workflows                                                  |
| -------------------------- | ----------------------------------- | ----------------------------------------------------------------- |
| [npm](docs/npm.md)         | `/npm/`                             | Bun and npm publish, install, search, distribution tags           |
| [Cargo](docs/cargo.md)     | `/cargo/`                           | Sparse index, Rust crate publish, resolve, yank and restore       |
| [PyPI](docs/pypi.md)       | `/pypi/legacy/` and `/pypi/simple/` | Wheel and source uploads, pip and uv installs, metadata sidecars  |
| [OCI](docs/oci.md)         | `/v2/`                              | Images and artifacts, manifests, tags, referrers, resumable blobs |
| [Maven](docs/maven.md)     | `/maven/`                           | Release artifacts, POMs, checksums, transitive dependencies       |
| [NuGet](docs/nuget.md)     | `/nuget/index.json`                 | v3 feed, push, search, restore, unlist and relist                 |
| [Go](docs/go.md)           | `/go/`                              | Authenticated module uploads and GOPROXY resolution               |
| [Generic](docs/generic.md) | `/generic/`                         | Versioned file uploads, ranged downloads and checksums            |

Flarehouse serves packages you publish yourself. Public dependencies stay on their own registries. The [upload settings](docs/self-host.md#upload-limits) default to 100 MB per request and publication, with a separate 64 MiB expansion budget for archives. npm sends base64 inside JSON, so the compressed tarball must fit in less than 75 MB at the default. The package history has a separate 4 MiB metadata limit. Each guide describes the supported protocol subset. Maven snapshots and organization-wide identity federation remain outside this release.

## Verify and extend

```sh
bun run format:check
bun run lint
bun run build
bun run test
bun run test:local
bun run test:routing
bun run playwright install chromium
bun run test:e2e
bun run smoke npm npm-large generic mcp
bun run smoke:worker npm npm-large generic mcp
bun run bench
bun run bench:installs
bun run bench:scale
bun run bench:worker:scale
bun run bench:large
bun run bench:worker:large
bun run bench:npm-history
bun run bench:worker:npm-history
```

[Cloudflare vs npmjs.org](docs/cloudflare-benchmark.md) covers live HTTPS installs, archive reads and the cost of checking grants. [Local performance and large uploads](docs/performance.md) includes the separate opt-in loopback comparison. [Blood server benchmarks](docs/blood-benchmarks.md) covers the native [Blood](blood/) server across all 8 package formats, MCP, console API, startup latency, and memory footprint. [Verification and benchmarks](docs/benchmarks.md) covers prerequisites for all eight native suites, local measurements, and how to repeat them. [Architecture and API](docs/integration.md) describes the storage contract, failure handling, operator costs, and adapter boundary.

## Blood server benchmarks

Measured on Apple M4 Max (macOS `arm64`), Blood `0.0.19` (`--release --opt 3 --lto thin`), on-disk SQLite, 75 operations / 7,092 timed samples with 0 errors ([full tables](docs/blood-benchmarks.md) · [raw JSON](docs/benchmarks/blood.json)):

| Metric                              |                                Blood (native) |
| ----------------------------------- | --------------------------------------------: |
| Standalone binary size              |                                      6.11 MiB |
| Cold startup (p50)                  |                                      37.18 ms |
| Idle / post-load memory (RSS)       |                          5.92 MiB / 13.03 MiB |
| Concurrent metadata reads (`c=8`)   | 56,227 – 158,138 ops/s (p50 `0.045–0.116 ms`) |
| Concurrent 16 KiB downloads (`c=8`) | 74,344 – 111,399 ops/s (p50 `0.067–0.102 ms`) |
| Package publish (`c=1`, 16 KiB)     |   1,647 – 10,333 ops/s (p50 `0.089–0.592 ms`) |
| MCP & console reads (`c=1`)         |           up to 28,731 ops/s (p50 `0.034 ms`) |

## Project status

Self-hosting preview. A private Worker with R2 passed live Bun and npm installation checks using three public packages.

## License

[MIT](LICENSE). Copyright (c) 2026 Bonemma SpA.
