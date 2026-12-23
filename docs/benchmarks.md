# Verification and performance

The [latest hosted comparison](locked-installs.md) measures empty-cache installs and authoritative permission checks against a live Worker. The [local comparison](performance.md) covers loopback reads and configurable upload measurements. The [Bun/TypeScript vs Blood comparison](blood-benchmarks.md) benchmarks the Bun/TypeScript server against the native Blood server (`blood/`) across 75 operations covering all 8 formats, MCP, console API, startup, and memory.

## Earlier single-object build measured on December 21, 2026

These are local loopback results on a shared Apple M4 Max, macOS arm64, Bun 1.5.0, npm 10.9.4, Node 22.22.0 and Wrangler 4.173.1. The protocol and install runs used Bun with SQLite in memory. The scale run used SQLite on disk. The other server was local workerd with simulated R2 and the Workers Cache API. The two servers were tested sequentially. Results include local client, transport, scheduling and emulator overhead. They do not measure production Cloudflare latency, CPU billing, R2 throttling, or worldwide cache hits.

**21,696 timed operations across four runs, zero reported errors.** Each run includes 71 cases. A separate client benchmark verified **256 frozen installs**. Read assertions compare actual bytes. Publication checks validate successful responses and subsequent downloads. MCP cases assert a successful tool response before timing. Warmup calls and correctness checks outside timed sections are excluded. An operation can contain several HTTP requests.

### Fresh and warm clients

Each trial installed eight scoped packages, each with a manifest, JS entry point and a 16 KiB random payload. A lockfile was generated before timing. Each cold trial removed client caches and `node_modules`. The next trial removed only `node_modules`. Both retained the lockfile, used the same server and disabled lifecycle scripts. The client process startup and exit are inside the measurement. Each installed payload was verified after the timer stopped. A fresh client cache does not clear the Worker cache. Each cell is median / p95 milliseconds, 16 samples per cell.

| Backend used for registry | Client |   Vendor, empty | Registry, empty |    Vendor, warm |  Registry, warm |
| ------------------------- | ------ | --------------: | --------------: | --------------: | --------------: |
| Bun and SQLite            | Bun    |   18.23 / 67.64 |   15.31 / 27.62 |   18.14 / 43.80 |    9.93 / 16.40 |
| Bun and SQLite            | npm    | 215.19 / 236.14 | 242.44 / 300.79 | 222.06 / 503.96 | 246.63 / 335.59 |
| Local workerd             | Bun    |   17.55 / 21.72 |   24.36 / 29.38 |  17.70 / 162.83 |    8.72 / 11.35 |
| Local workerd             | npm    | 215.67 / 341.74 | 264.47 / 293.29 | 211.05 / 281.94 | 256.83 / 298.16 |

Vendored dependencies use relative `file:vendor/@fixture/...` paths. The vendor baseline was repeated independently in each run and makes no registry calls. Package managers can use links for file dependencies. There are no external dependencies or lifecycle scripts in this comparison. On this host Bun benefited from a warm client cache. npm remained slower through the registry than through local files. A 10× overall improvement has not been demonstrated.

### Per-format HTTP measurements

Local workerd, 16 KiB input, p95 wall-clock milliseconds. Each publish creates a fresh package. The first download uses a distinct artifact. The repeat cases use one artifact per format and run sequentially, then with eight in flight. Publish and first download have 12 samples each. The remaining columns use 160 samples each.

| Format  | Publish set | First download | Metadata | Repeat download | Repeat download at 8 |
| ------- | ----------: | -------------: | -------: | --------------: | -------------------: |
| npm     |       84.00 |          12.20 |    11.39 |            5.18 |                24.74 |
| Cargo   |       20.52 |          15.62 |     6.38 |            5.53 |                17.82 |
| PyPI    |       52.91 |          35.99 |     6.44 |            5.85 |                18.10 |
| OCI     |       24.88 |           6.99 |     7.94 |            5.57 |                21.25 |
| Maven   |       37.15 |           7.93 |     7.18 |            5.49 |                20.23 |
| NuGet   |       16.33 |           7.49 |     5.68 |            6.02 |                21.06 |
| Go      |       58.88 |          47.94 |    15.75 |            8.08 |                22.20 |
| Generic |       12.92 |          15.41 |     5.03 |            6.77 |                15.92 |

[Fixtures](../scripts/bench/fixtures.ts) include format-specific envelopes. OCI uploads two blobs and a manifest. Maven uploads a JAR and POM, and Go uploads three module files. Their metadata operations are a tagged manifest, Maven metadata and a Go version list respectively. The initial HTTP connection and runtime warmup can influence the first case. Treat small-sample p95 and p99 values as near-max observations.

### Additional measurements

Sequential p95 milliseconds. The 1 MiB run uses 32 repeated reads per case and six publishes and first reads per format. The catalog contains 96 packages at 16 KiB and 48 at 1 MiB. Search and list cases therefore operate over different catalog sizes.

| Operation               | Bun 16 KiB | workerd 16 KiB | Bun 1 MiB | workerd 1 MiB |
| ----------------------- | ---------: | -------------: | --------: | ------------: |
| npm install-v1 metadata |       0.13 |           4.99 |      0.24 |          6.38 |
| npm first download      |       1.48 |          12.20 |      1.21 |         28.52 |
| npm repeat download     |       0.60 |           5.18 |      1.62 |         26.67 |
| MCP search              |       0.61 |          14.95 |      0.87 |         13.30 |
| MCP verify actual bytes |       0.25 |           6.69 |      2.03 |         16.84 |
| Console catalog         |       0.61 |          14.29 |      0.73 |         10.88 |
| 128-byte range          |       0.13 |           4.16 |      0.51 |         16.36 |

Local workerd observed 3,364 hits and 97 misses at 16 KiB, then 676 hits and 49 misses at 1 MiB. These counts include untimed requests with the cache diagnostic header. Repeating the same artifact intentionally favors hits. No production hit ratio is implied.

Raw JSON includes p50, p95, p99, operations per second, sample count, errors, concurrency and payload size for HTTP. Install JSON contains individual trial times.

| Server  | HTTP runs                                                                                                   | Frozen installs                                             |
| ------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Bun     | [16 KiB](benchmarks/bun-sqlite-memory-16384.json), [1 MiB](benchmarks/bun-sqlite-memory-1048576.json)       | [All trials](benchmarks/bun-sqlite-memory-installs.json)    |
| workerd | [16 KiB](benchmarks/workerd-r2-simulated-16384.json), [1 MiB](benchmarks/workerd-r2-simulated-1048576.json) | [All trials](benchmarks/workerd-r2-simulated-installs.json) |

### Catalog, contention and file limits

The [scale harness](../scripts/bench/scale.ts) uses a fresh registry and scoped tokens. The [SQLite run](benchmarks/bun-sqlite-disk-scale.json) uses a temporary on-disk database in WAL mode. The [workerd run](benchmarks/workerd-r2-simulated-scale.json) uses the local R2 simulation. Timings include reading response bodies and verifying the returned content. A single observation is a duration, with no percentile estimate. Each remaining cell shows median / p95 in milliseconds.

| Operation                         | Samples | SQLite on disk |   Local workerd |
| --------------------------------- | ------: | -------------: | --------------: |
| Create distinct packages          |    1024 |   4.45 / 12.34 |  80.89 / 132.87 |
| First 100 packages                |      20 |    1.92 / 4.54 |   13.64 / 27.76 |
| One exact grant                   |      20 |   0.80 / 14.34 |    5.30 / 15.38 |
| All pages of 1024 packages        |       5 |  15.06 / 57.46 | 126.69 / 145.56 |
| Different versions of one package |      32 |    5.64 / 8.38 | 416.15 / 619.32 |
| Different bytes at one version    |      32 |    2.96 / 3.03 |   71.43 / 72.20 |
| Identical publication replay      |      32 |    2.21 / 2.23 |   50.83 / 51.04 |
| 10 MiB publish                    |       1 |          69.66 |          216.79 |
| 10 MiB first read                 |       1 |          17.88 |          309.95 |
| 10 MiB repeat read                |      12 |  11.63 / 17.88 |   56.52 / 73.10 |
| Last 128 bytes of 10 MiB          |      20 |    5.85 / 8.84 |    6.10 / 16.72 |

The test published 1,024 packages with 16 requests in flight, followed every cursor and compared all names with the originals. An exact read grant could see only one package, could not access another package after its cache was populated and could not write to its own package. The test compared all bytes of the 10 MiB payload and checked that a file one byte larger was rejected without publication. The current scale script explicitly configures this low test budget to keep the boundary case reproducible.

With 32 concurrent writers publishing distinct versions of one package, both runs preserved every version and verified all file contents. Clients retried 0 times on disk and 0 times on workerd in the table above. When writers raced to publish different bytes to one version, one write succeeded and the other 31 returned the expected `409`. Replaying the winning bytes succeeded for all 32 clients.

**Contention varies.** In an [earlier local run](benchmarks/workerd-hot-key-retries.json), 8 requests exhausted the conditional write budget and returned `503`. Clients honored `Retry-After` with jitter. All versions eventually committed, with p95 of 4069 ms including retries. The following three runs completed without client retries ([one](benchmarks/workerd-scale-repeat-1.json), [two](benchmarks/workerd-scale-repeat-2.json), [three](benchmarks/workerd-scale-repeat-3.json)). The emulator cannot establish production write capacity. Serialize frequent releases to the same package and monitor throttling in staging.

The [earlier range implementation](benchmarks/workerd-range-baseline.json) streamed through the cached response to reach its final 128 bytes. Median time was 18.25 ms. Asking the Cache API for that interval directly took 6.10 ms in the local run above. This is a single-machine comparison of one operation.

## Reproduce

Use a POSIX shell, Bun 1.4.4+ and Node 22.12+. The native suites also need npm, Cargo and Rust, Python 3 with pip, uv, Maven and JDK 21+, .NET SDK 9, Go, and ORAS. This run used Cargo 1.90.0, Python 3.11.11, uv 0.6.0, Maven 3.9.16, .NET SDK 9.0.202, Go 1.22.4 and ORAS 1.2.3. Set `MAVEN_BIN` or `ORAS_BIN` to trusted absolute executables when they are off PATH. Toolchains may need network access to download standard build plugins, dependencies and Chromium. Fixture publications use disposable loopback servers. Do not supply real credentials.

```sh
bun install --frozen-lockfile
bun run format:check
bun run lint
bun run build
bun run test
bun run test:local
bun run playwright install chromium
bun run test:e2e
bun run smoke
bun run smoke npm-large
bun run smoke:worker npm npm-large cargo pypi oci maven nuget go generic mcp
```

`test:local` checks credential generation, persisted artifacts, SQLite restart, session invalidation, owner rotation and scoped reads through the official MCP SDK. Browser tests cover the public page, both themes, the prompt clipboard, package management, downloads and switching credentials. Go smoke uses a module-restricted Basic relay on loopback. Docker-compatible manifests are checked with ORAS and HTTP. A real Docker daemon and the production HTTPS flow are separate checks.

From a quiet machine with the web assets built, run these commands sequentially. The scale scripts explicitly select a 10 MiB test budget and check that one byte more fails with `413`. See [larger inputs and operator limits](performance.md#why-the-fixed-10-mib-ceiling-was-removed) for the current upload tests. The scripts write to `tmp/results/`. Inspect the JSON and record the client versions and system load before comparing runs.

```sh
BENCH_INSTALLS=16 bun run bench:installs
BENCH_INSTALLS=16 bun run bench:worker:installs
for target in bench bench:worker; do
  BENCH_BYTES=16384 BENCH_N=160 BENCH_WRITES=12 BENCH_CONCURRENCY=8 bun run "$target"
  BENCH_BYTES=1048576 BENCH_N=32 BENCH_WRITES=6 BENCH_CONCURRENCY=8 bun run "$target"
done
bun run bench:scale
bun run bench:worker:scale
```

## Proposed staging gates

The [first Cloudflare run](cloudflare-benchmark.md) measured a small public npm fixture from Santiago over HTTPS. The targets below cover larger workloads and remain open.

- Test from the actual CI region and Santiago over HTTPS, from two additional regions if used, with a new private bucket and disposable scoped credentials. Measure connection setup, time to first byte and completed download separately. Collect Worker CPU, R2 operation counts, cache diagnostics and throttles. Never record tokens.
- Begin with at least 1,000 reads per region and case, with 1, 8 and 32 concurrent clients, and 100 distinct publishes per package-size group. At 16 KiB target p95 under 150 ms for authenticated warm downloads, 350 ms for uncached metadata and 1.5 seconds for an npm publish. Test 1 MiB and near-limit payloads independently. Set realistic transfer targets from available bandwidth.
- Use an unchanged product dependency tree and lockfile for repeated empty-cache and warm-cache builds. Compare registry, vendor and previous release baselines on the same runner. Track p50, p95, p99 and timeouts. A proposed adoption gate is less than a 10% increase in median total clean CI time across at least 30 paired runs.
- Race distinct versions, simultaneous different bytes at one version and two tags on one OCI digest. Include requests above one write per second on the same metadata key. Require no lost successful commits, no mixed bytes, no authorization or integrity failures, and retryable responses for unresolved contention. Check immediate revocation on warm reads and suppression of hidden names.
- Practice a cold cache, unavailable storage and a new-epoch restore. Verify checksums and rerun native installs before advancing the pilot. Record failed requests separately from successful timings.
