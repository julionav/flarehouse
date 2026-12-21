# Flarehouse local performance and upload sizes

See [Cloudflare vs npmjs.org](cloudflare-benchmark.md) for the separate live HTTPS results. The tables below describe local servers.

Measured December 21, 2026 on a shared Apple M4 Max running macOS arm64, Bun 1.5.0, npm 10.9.4, Node 22.22.0 and Wrangler 4.173.1. All Flarehouse runs on this page used loopback. The Worker ran in local workerd with simulated R2 and the Cache API. Only the [opt-in comparison](../scripts/bench/public-npm.ts) used the public internet. Nothing was uploaded to a public registry.

## Installing from Flarehouse and npmjs.org

**Empty-cache installs finished sooner against both local servers. With warm caches, Bun took about 13–15 ms on all three endpoints and npm finished fastest against the public registry.** The public service included an internet round trip over HTTPS. Both local servers used HTTP on the same computer and checked a scoped token. These times answer how long these clients took on this machine. The deployed comparison uses a single client in Santiago. A product CI decision still requires the actual runner and dependency graph.

Each cell is the nearest-rank p50 in milliseconds from 12 trials. Lower is faster. [Individual times, package hashes and observed cache headers](benchmarks/npm-comparison.json) include outliers. With this sample count the nearest-rank p95 is the maximum observed time.

| Operation               | Flarehouse on Bun and SQLite | Flarehouse on workerd | registry.npmjs.org |
| ----------------------- | ---------------------------: | --------------------: | -----------------: |
| Bun, empty cache        |                        65.06 |                 72.32 |             543.84 |
| Bun, warm cache         |                        14.78 |                 13.25 |              13.48 |
| npm, empty cache        |                       342.12 |                343.63 |             563.14 |
| npm, warm cache         |                       356.64 |                383.38 |             333.97 |
| fflate version metadata |                         0.46 |                  4.55 |              14.86 |
| semver archive          |                         1.11 |                  3.86 |              17.44 |
| fflate archive          |                         0.37 |                  3.71 |              23.31 |
| TypeScript archive      |                         3.06 |                 20.78 |             207.77 |

The clients used three packages pinned by `bun.lock`, each with no runtime dependencies. They were semver 7.8.6 (33,566 bytes), fflate 0.8.4 (184,029 bytes) and TypeScript 5.9.3 (4,377,468 bytes). The harness checked the public manifests and SHA-512 integrity, copied the exact tarballs into two temporary loopback registries and checked direct downloads byte for byte. Both the public CDN and local Worker reported cache hits on all 36 timed tarball reads per endpoint. SQLite bypassed that cache. The scoped local registries required fresh authorization even on a cache hit.

The harness generated each client's lockfile before timing and rotated the order of registries. It disabled lifecycle scripts, npm audit, funding and update checks. Each pair started with empty client caches and no `node_modules`, then removed only `node_modules` for the warm trial. Server caches could be warm in both cases. The timed command included process startup, extraction and exit. Verification of the installed names, versions and unchanged lockfile ran after the timer. These 144 installs used `bun install --frozen-lockfile` and [`npm ci`](https://docs.npmjs.com/cli/npm-ci/). The separate 144 direct HTTP reads included receipt of the body on a reusable connection. The version metadata checks verified the selected version, its tarball URL and integrity. Registries may return different-sized metadata.

## What improved over the previous Flarehouse build

The largest repeatable gains were for long package histories. The adapter returned a warm full response for 500 versions 23.18× faster. Across authenticated HTTP, reads of the latest release and unchanged metadata for 2,000 versions improved by more than 10× on SQLite. The Worker returned that full history 5.48× faster. For one version, its full response took about 0.39 ms longer. The adapter measurements isolate protocol work in memory. HTTP measurements include grants, storage checks, routing and transfer through receipt of the decoded body. workerd can transfer gzip-encoded metadata, which the client decodes.

| Layer and request                                   | Previous p50 (ms) | Current p50 (ms) | Speedup |
| --------------------------------------------------- | ----------------: | ---------------: | ------: |
| Adapter only, warm full response, 500 versions      |            0.4695 |           0.0202 |  23.18× |
| SQLite in memory, 180 versions, install metadata    |            0.6018 |           0.1164 |   5.17× |
| SQLite in memory, 97 packages, search               |            1.0934 |           0.3044 |   3.59× |
| SQLite on disk, 1 version, full metadata            |            0.1275 |           0.0950 |   1.34× |
| SQLite on disk, 500 versions, full metadata         |            0.6840 |           0.1453 |   4.71× |
| SQLite on disk, 2,000 versions, install metadata    |            2.8876 |           0.3144 |   9.18× |
| SQLite on disk, 2,000 versions, full metadata       |            3.8243 |           0.4128 |   9.26× |
| SQLite on disk, 2,000 versions, latest release      |            1.8275 |           0.1731 |  10.55× |
| SQLite on disk, 2,000 versions, unchanged, HTTP 304 |            1.8841 |           0.1706 |  11.04× |
| Workerd, 1 version, full metadata                   |            3.5751 |           3.9678 |   0.90× |
| Workerd, 500 versions, full metadata                |            6.5794 |           3.6674 |   1.79× |
| Workerd, 2,000 versions, install metadata           |            9.2800 |           3.4643 |   2.68× |
| Workerd, 2,000 versions, full metadata              |           20.2524 |           3.6986 |   5.48× |
| Workerd, 2,000 versions, latest release             |            7.0603 |           3.3553 |   2.10× |
| Workerd, 2,000 versions, unchanged, HTTP 304        |            6.5343 |           2.7656 |   2.36× |

The [complete read comparison](benchmarks/npm-before-after.json) records six paired runs, alternating which build ran first. For each case, divide the median of the six previous-build p50s by the median of the six updated-build p50s. The individual p50s and p95s are included. The same scripts and dependencies ran against both source trees. The baseline was the earlier single-object source archive, identified by SHA-256 in the report. There were 173,136 timed samples across 68 cases. For the 2,000-version full workerd response, individual paired speedups ranged from 4.78× to 5.69×. A ratio is omitted if either median rounds to zero. Treat tiny differences as noise. The results vary with CPU contention, garbage collection and emulator overhead.

- [Package history](../scripts/bench/npm-history.ts) seeded deterministic metadata for 1, 25, 180, 500, 1,000 and 2,000 versions in a fresh on-disk SQLite database or simulated bucket. Each case validated a complete response, warmed up 10 times and measured 100 sequential HTTP requests. An unchanged request used `If-None-Match` and required an empty `304`. All cases checked status, ETag and byte count. The harness also checked grant revocation. This suite measures reads, with no publication time in the results.
- [npm read paths](../scripts/bench/npm-reads.ts) include a [no-storage adapter suite](../scripts/bench/npm-adapter.ts), then authenticated HTTP against SQLite in memory. This suite includes tag changes, a new release, yanking, a rotating workspace, search, explicit versions and unchanged responses. The 180-version HTTP case includes a large README. A package with the same version count can have very different costs.
- [Revalidated snapshots](../src/core/snapshots.ts) use a covering SQLite index or a conditional R2 read to avoid reparsing unchanged documents. Serialized views have independent byte budgets. On a tag or version change the npm adapter can reuse unchanged portions of the metadata. The Worker can reuse [compressed responses](../src/worker-encoding.ts) for eligible reads. There is no grace period for stale grants or mutable tags.

## Why the fixed 10 MiB ceiling was removed

The original server buffered the whole file and capped the HTTP body at 16 MiB. npm also sends a [base64 attachment inside JSON](https://github.com/npm/cli/blob/latest/workspaces/libnpmpublish/lib/publish.js#L126-L130). A 10 MiB tarball takes about 13.33 MiB for the attachment alone. Retaining the encoded text, parsed document, decoded bytes and validation buffers together made larger uploads risky in a [128 MB Worker isolate shared by concurrent requests](https://developers.cloudflare.com/workers/platform/limits/). The 10 MiB value was an application guard. The public comparison only performed reads. It establishes no maximum publish size for npmjs.org.

[Upload settings](self-host.md#upload-limits) now default to **100,000,000 bytes** for each request and publication and **67,108,864 bytes** for archive expansion. Operators can raise or lower either. Large files use private 8 MiB blocks, streamed hashes and an atomic publication record. Archive checks and grant checks still run. The effective size depends on the protocol, the ingress proxy, archive expansion, metadata, CPU and storage operation limits.

All eight formats passed with random 20 and 48 MiB inputs on both backends at the defaults. A larger run used **200,000,000 request bytes and 160,000,000 unpacked bytes** for a 104 MiB input. Each run verified publication, first and repeated full downloads, an exact 128-byte range crossing a block boundary and anonymous denial. [All 48 results](benchmarks/uploads.json) include individual times. The requests used generated protocol fixtures, with one measurement per case. Treat these as capacity checks. The native npm and Bun tests separately published 13 MiB payloads from both CLIs and installed both results with each CLI.

| npm payload | workerd request bytes including base64 | SQLite publish (ms) | workerd publish (ms) | workerd repeat download (ms) |
| ----------- | -------------------------------------: | ------------------: | -------------------: | ---------------------------: |
| 20 MiB      |                             27,968,790 |              557.87 |               860.86 |                        33.64 |
| 48 MiB      |                             67,123,590 |              417.00 |              1911.51 |                        46.38 |
| 104 MiB     |                            145,433,171 |             1157.11 |              2625.18 |                        73.28 |

The 104 MiB npm example needs about 145 MB on the wire. A [Cloudflare Free or Pro zone](https://developers.cloudflare.com/workers/platform/limits/#request-limits) enforces 100 MB, even when the application allows more. The Business zone limit is 200 MB. Check the actual site configuration and test CPU usage before deploying. The local simulator does not enforce all production limits. A per-request limit also differs from the total across multiple OCI layers.

## Other coverage

The full local protocol matrix ran 71 cases per server and payload size, with 16 KiB and 1 MiB inputs, including token rejection, MCP, catalog and file checks. Across 21,696 timed operations the harness reported zero errors. The [original matrix and commands](benchmarks.md) use the same sample counts. Current reports follow.

| Runtime         | 16 KiB                                                      | 1 MiB                                                         | Catalog and contention                                             | Vendored and registry installs                                      |
| --------------- | ----------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------- |
| Bun with SQLite | [Small](benchmarks/current/bun-sqlite-memory-16384.json)    | [Large](benchmarks/current/bun-sqlite-memory-1048576.json)    | [On disk](benchmarks/current/bun-sqlite-disk-scale.json)           | [128 trials](benchmarks/current/bun-sqlite-memory-installs.json)    |
| Local workerd   | [Small](benchmarks/current/workerd-r2-simulated-16384.json) | [Large](benchmarks/current/workerd-r2-simulated-1048576.json) | [Simulated R2](benchmarks/current/workerd-r2-simulated-scale.json) | [128 trials](benchmarks/current/workerd-r2-simulated-installs.json) |

Each scale run verified pagination of 1,024 packages, an exact read grant, 32 concurrent version publishes, conflicting writers at the same version, identical replays and range reads. The scale harness deliberately configures a 10 MiB budget to check the boundary and one-byte-over rejection. A rejected upload leaves no package record. The 256 installs in this matrix use eight small synthetic scoped packages and separate vendor copies. They are independent of the public comparison.

An additional local upgrade check created a fresh database on the earlier build with 9 MiB npm and generic inputs and a scoped token. The new build served those files and accepted identical retries, added a 17 MiB generic file, reopened the database, verified full and ranged reads and denied the original token after revocation. In-progress OCI upload sessions from the old layout must restart. See the [rollback notes](self-host.md#recovery).

## Repeat locally

Use the [verification prerequisites](benchmarks.md) and run one workload at a time. Tests and the default benchmarks use only synthetic packages and disposable local credentials. Reports go to `tmp/results/`. To compare builds, set `BENCH_BASELINE` to a trusted, compatible Flarehouse source directory. The comparison runs that directory's `src/` with the current harness and installed dependencies in temporary folders. It never modifies the baseline.

```sh
bun install --frozen-lockfile
bun run build
bun run smoke npm npm-large
bun run smoke:worker npm npm-large
bun run bench:npm-history --json
bun run bench:worker:npm-history
bun run bench:npm-reads --json
BENCH_BASELINE=/path/to/previous/flarehouse BENCH_PAIRS=6 bun run bench:npm-compare

for target in bench:large bench:worker:large; do
  BENCH_MIB=20 bun run "$target"
  BENCH_MIB=48 bun run "$target"
  BENCH_MIB=104 BENCH_UPLOAD_BYTES=200000000 BENCH_UNPACKED_BYTES=160000000 bun run "$target"
done
```

The following opt-in command makes anonymous reads of three public packages on `registry.npmjs.org`. All writes go to throwaway loopback instances. It is excluded from CI.

```sh
BENCH_PUBLIC_INSTALLS=12 BENCH_PUBLIC_READS=12 bun run bench:public-npm
```

The [staging gates](benchmarks.md#proposed-staging-gates) describe follow-up measurements on a deployed instance. Those are proposed targets. No production latency, capacity, availability or cost was measured here.
