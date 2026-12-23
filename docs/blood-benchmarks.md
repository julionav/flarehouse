# Bun/TypeScript vs Blood benchmarks

Apples-to-apples loopback comparison between the TypeScript implementation running on **Bun + Effect + SQLite** (`src/local.ts`) and the native **Blood** implementation (`blood/`, compiled with `blood 0.0.19`, `--release --opt 3 --lto thin`).

Both servers were tested sequentially from the same hardened commit on the same machine, against the same harness ([`scripts/bench-compare.ts`](../scripts/bench-compare.ts)), using identical fixtures, scoped bearer tokens, real SQLite on-disk storage, and full response/byte assertions.

- **Date:** December 23, 2026
- **Host:** Apple M4 Max (16 cores, 128 GiB RAM), macOS 26.6.2 (`arm64`)
- **Runtimes:** Bun `1.5.0`, Blood `0.0.19` (`#54f5e63e`)
- **Workload:** 75 operations across all 8 package formats (npm, Cargo, PyPI, OCI, Maven, NuGet, Go, Generic), MCP JSON-RPC tools & resources, console API, HTTP range/HEAD/304, and auth rejection — **7,092 timed samples per server, 0 errors on both**
- **Raw JSON:** [Bun/TypeScript](benchmarks/blood-vs-bun-ts-bun.json) · [Blood](benchmarks/blood-vs-bun-ts-blood.json)

## Headline summary

| Metric                                      |           Bun / TypeScript |                 Blood (native) |                        Comparison |
| ------------------------------------------- | -------------------------: | -----------------------------: | --------------------------------: |
| **Cold startup (p50, 5 trials)**            |                   94.71 ms |                       37.18 ms |                  **2.55× faster** |
| **Idle memory (RSS)**                       |                  57.53 MiB |                       5.92 MiB |                   **9.72× lower** |
| **Post-load memory (RSS)**                  |                 125.47 MiB |                      13.03 MiB |                   **9.63× lower** |
| **Standalone binary size**                  | n/a (requires Bun runtime) |                       6.11 MiB |                 Single executable |
| **Throughput across 75 ops (geomean)**      |                      1.00× |                      **3.20×** | Median **2.86×** (0.49× – 22.50×) |
| **Peak concurrent read throughput (`c=8`)** |  34,893 ops/s (NuGet meta) | **158,138 ops/s** (Cargo meta) |                    **4.53× peak** |
| **Peak concurrent 16 KiB download (`c=8`)** |         26,681 ops/s (npm) |      **111,399 ops/s** (Cargo) |                    **4.18× peak** |
| **Errors across 7,092 samples**             |                          0 |                              0 |                            Parity |

> **Startup note:** The first cold spawn of the freshly compiled Blood binary on macOS took `477.26 ms` (OS code-signature / dyld warm-up); the remaining four cold spawns were `37.04–37.24 ms` (Bun/TS trials were `90.79–136.72 ms`).

## Package format throughput & latency (16 KiB payloads)

Each publish writes a fresh package (`12` samples, `c=1`). Metadata and repeat downloads run `120` samples at `c=1` and `c=8`. Every download verifies exact payload bytes.

### Concurrent reads (`c=8`, 120 samples each)

| Format      | Op       | Bun/TS ops/s | Blood ops/s |   Speedup | Bun/TS p50 / p95 (ms) | Blood p50 / p95 (ms) |
| ----------- | -------- | -----------: | ----------: | --------: | --------------------: | -------------------: |
| **npm**     | metadata |       31,030 |      56,227 | **1.81×** |         0.239 / 0.593 |        0.116 / 0.369 |
| **npm**     | download |       26,681 |      74,344 | **2.79×** |         0.234 / 0.447 |        0.102 / 0.124 |
| **Cargo**   | metadata |       21,990 |     158,138 | **7.19×** |         0.290 / 1.173 |        0.045 / 0.067 |
| **Cargo**   | download |       19,015 |     111,399 | **5.86×** |         0.271 / 1.835 |        0.069 / 0.091 |
| **PyPI**    | metadata |       24,292 |     138,875 | **5.72×** |         0.285 / 0.562 |        0.053 / 0.083 |
| **PyPI**    | download |       21,336 |      76,126 | **3.57×** |         0.267 / 1.217 |        0.071 / 0.517 |
| **OCI**     | metadata |       24,790 |     123,759 | **4.99×** |         0.271 / 0.540 |        0.060 / 0.082 |
| **OCI**     | download |       22,053 |     107,355 | **4.87×** |         0.281 / 0.758 |        0.071 / 0.091 |
| **Maven**   | metadata |       27,957 |     145,366 | **5.20×** |         0.283 / 0.367 |        0.053 / 0.074 |
| **Maven**   | download |       22,139 |     107,059 | **4.84×** |         0.277 / 0.893 |        0.072 / 0.091 |
| **NuGet**   | metadata |       34,893 |     147,481 | **4.23×** |         0.217 / 0.318 |        0.054 / 0.065 |
| **NuGet**   | download |       24,820 |      81,416 | **3.28×** |         0.270 / 0.548 |        0.070 / 0.450 |
| **Go**      | metadata |       28,701 |     140,003 | **4.88×** |         0.199 / 0.949 |        0.055 / 0.083 |
| **Go**      | download |       19,144 |     109,248 | **5.71×** |         0.340 / 0.779 |        0.070 / 0.088 |
| **Generic** | metadata |       31,120 |     151,030 | **4.85×** |         0.205 / 0.466 |        0.051 / 0.070 |
| **Generic** | download |       20,631 |     100,233 | **4.86×** |         0.305 / 0.755 |        0.067 / 0.146 |

### Publish (`c=1`, 12 fresh packages per format)

| Format      | Bun/TS ops/s | Blood ops/s |    Speedup | Bun/TS p50 / p95 (ms) | Blood p50 / p95 (ms) |
| ----------- | -----------: | ----------: | ---------: | --------------------: | -------------------: |
| **npm**     |          599 |       3,244 |  **5.41×** |         1.269 / 5.820 |        0.219 / 1.175 |
| **Cargo**   |          900 |       5,306 |  **5.89×** |         0.840 / 3.270 |        0.164 / 0.390 |
| **PyPI**    |          806 |       6,700 |  **8.31×** |         0.377 / 5.652 |        0.133 / 0.260 |
| **OCI**     |        1,229 |       2,258 |  **1.84×** |         0.647 / 2.464 |        0.421 / 0.671 |
| **Maven**   |          665 |       2,383 |  **3.59×** |         0.682 / 5.770 |        0.422 / 0.457 |
| **NuGet**   |          641 |       9,040 | **14.10×** |         0.300 / 8.300 |        0.099 / 0.181 |
| **Go**      |        1,521 |       1,647 |  **1.08×** |         0.525 / 1.427 |        0.592 / 0.672 |
| **Generic** |        2,043 |      10,333 |  **5.06×** |         0.220 / 3.323 |        0.089 / 0.131 |

### Sequential reads (`c=1`, 120 samples; first download 12 samples)

| Format      | First download (Bun → Blood) |      Metadata (Bun → Blood) | Repeat download (Bun → Blood) |
| ----------- | ---------------------------: | --------------------------: | ----------------------------: |
| **npm**     |   1,332 → 10,846 (**8.14×**) |  6,170 → 12,379 (**2.01×**) |    6,375 → 11,526 (**1.81×**) |
| **Cargo**   |   5,869 → 12,853 (**2.19×**) |  6,973 → 16,646 (**2.39×**) |    8,640 → 25,417 (**2.94×**) |
| **PyPI**    |   3,472 → 23,140 (**6.66×**) |  7,856 → 28,301 (**3.60×**) |    4,451 → 24,734 (**5.56×**) |
| **OCI**     |   7,889 → 22,749 (**2.88×**) | 10,494 → 26,582 (**2.53×**) |    8,593 → 24,584 (**2.86×**) |
| **Maven**   |  10,768 → 17,376 (**1.61×**) |  6,157 → 28,420 (**4.62×**) |   12,268 → 21,670 (**1.77×**) |
| **NuGet**   |  10,736 → 24,161 (**2.25×**) | 12,997 → 27,968 (**2.15×**) |   11,305 → 24,135 (**2.13×**) |
| **Go**      |  11,337 → 23,760 (**2.10×**) | 15,610 → 28,305 (**1.81×**) |   12,697 → 24,465 (**1.93×**) |
| **Generic** |  11,916 → 12,523 (**1.05×**) | 16,995 → 27,991 (**1.65×**) |   12,973 → 24,865 (**1.92×**) |

## MCP, Console, HTTP & Auth operations (`c=1`)

| Operation                      | Bun/TS ops/s | Blood ops/s |    Speedup | Bun/TS p50 / p95 (ms) | Blood p50 / p95 (ms) |
| ------------------------------ | -----------: | ----------: | ---------: | --------------------: | -------------------: |
| `MCP get_package`              |        1,185 |      26,659 | **22.50×** |         0.430 / 2.890 |        0.037 / 0.040 |
| `MCP search`                   |          598 |       9,106 | **15.24×** |         1.278 / 4.267 |        0.039 / 0.066 |
| `MCP registry_info`            |        1,776 |      25,581 | **14.41×** |         0.479 / 1.045 |        0.039 / 0.042 |
| `MCP list_packages`            |        1,637 |      22,992 | **14.04×** |         0.448 / 1.030 |        0.043 / 0.046 |
| `MCP list_versions`            |        2,337 |      28,731 | **12.29×** |         0.359 / 0.943 |        0.034 / 0.038 |
| `console catalog`              |          746 |       5,318 |  **7.13×** |         1.247 / 1.638 |        0.094 / 1.238 |
| `console detail`               |        4,207 |      23,608 |  **5.61×** |         0.228 / 0.315 |        0.036 / 0.078 |
| `MCP integrity`                |        1,933 |       9,843 |  **5.09×** |         0.492 / 0.649 |        0.046 / 0.082 |
| `session (token auth)`         |        5,990 |      23,523 |  **3.93×** |         0.159 / 0.231 |        0.040 / 0.063 |
| `MCP resources/list`           |        1,630 |       6,301 |  **3.87×** |         0.480 / 1.292 |        0.049 / 0.081 |
| `MCP list_files`               |       10,065 |      28,288 |  **2.81×** |         0.097 / 0.144 |        0.035 / 0.040 |
| `console tokens list`          |        9,230 |      25,850 |  **2.80×** |         0.097 / 0.160 |        0.037 / 0.055 |
| `byte range` (128 B)           |        8,980 |      25,176 |  **2.80×** |         0.078 / 0.140 |        0.039 / 0.045 |
| `MCP tools/list`               |       11,152 |      27,937 |  **2.51×** |         0.057 / 0.105 |        0.035 / 0.041 |
| `npm install-v1`               |       10,494 |      26,375 |  **2.51×** |         0.086 / 0.142 |        0.037 / 0.041 |
| `MCP read_file`                |       11,502 |      28,645 |  **2.49×** |         0.081 / 0.123 |        0.034 / 0.038 |
| `artifact HEAD`                |       10,845 |      25,923 |  **2.39×** |         0.086 / 0.132 |        0.038 / 0.043 |
| `artifact 304`                 |       11,461 |      26,350 |  **2.30×** |         0.079 / 0.135 |        0.036 / 0.044 |
| `MCP get_install_instructions` |       14,574 |      27,998 |  **1.92×** |         0.056 / 0.090 |        0.035 / 0.040 |
| `auth forbidden (403)`         |       16,120 |      25,910 |  **1.61×** |         0.055 / 0.092 |        0.038 / 0.044 |
| `deployment health`            |       19,989 |      28,008 |  **1.40×** |         0.050 / 0.070 |        0.035 / 0.039 |
| `auth denied (401)`            |       18,188 |      24,449 |  **1.34×** |         0.050 / 0.085 |        0.036 / 0.046 |
| `MCP resources/read`           |        8,386 |       9,163 |  **1.09×** |         0.111 / 0.153 |        0.039 / 0.054 |
| `MCP resolve_dependencies`     |       10,123 |       8,747 |      0.86× |         0.088 / 0.139 |        0.037 / 0.058 |
| `MCP compare_versions`         |       14,977 |      10,671 |      0.71× |         0.066 / 0.080 |        0.036 / 0.090 |
| `yank + restore cycle`         |        2,880 |       1,792 |      0.62× |         0.207 / 0.986 |        0.545 / 0.577 |
| `tag + untag cycle`            |        3,761 |       1,831 |      0.49× |         0.219 / 0.759 |        0.542 / 0.569 |

### Where Blood was slower (and why)

- **`tag + untag cycle` (0.49×) and `yank + restore cycle` (0.62×):** Each cycle executes two durable SQLite write transactions with explicit `BEGIN IMMEDIATE` + `COMMIT` in Blood's `bsqlite` storage layer, hitting ~0.27 ms per durable write.
- **`MCP compare_versions` (0.71×) and `MCP resolve_dependencies` (0.86×):** Blood's median latency was roughly **2× lower** (`0.036–0.037 ms` vs `0.066–0.088 ms`), but a single `~1.2–4.1 ms` scheduling pause in `120` samples pulled mean `ops/s` down.

## Blood formal verification & sanitizer suite

Beyond unit and HTTP parity tests, the Blood implementation includes an executable specification and property/fuzz suite in [`blood/verify_tests.blood`](../blood/verify_tests.blood) using Blood's `verify` package:

- `blood check --all-errors` — type, capability, and effect verification
- `blood test` — 16/16 tests including exhaustive state-machine proof (`Spec.explore`) and mutation gate (`verify.breaks`), plus 5 `verify.property` suites (3,000 randomized trials)
- `blood test verify_tests.blood -k "seeded" --seeds 0:100` — 100 deterministic seeds
- `blood test verify_tests.blood -k "tape fuzz" --fuzz 3s` — coverage-guided VM fuzzing (`14,784` cases, `0` failures)
- `blood test --guard`, `--asan`, `--ubsan`, `--tsan`, `--release` — all pass (`15/15` native tests each)
- `blood lint --dead --entry flarehouse.main ...` — `0` dead definitions

## Reproduce

Requires Bun `1.4.4+` and Blood `0.0.19+` (`blood` on `PATH`). Run sequentially on a quiet host:

```sh
# 1. Build web assets (served by both Bun/TS and Blood)
bun install --frozen-lockfile
bun run build:web

# 2. Build the release Blood binary
(cd blood && blood build --release --opt 3 --lto thin -o ./flarehouse-blood)

# 3. Run identical loopback benchmarks against both servers
bun run bench:compare:bun
bun run bench:compare:blood
```

You can tune workload parameters via environment variables (`BENCH_N`, `BENCH_WRITES`, `BENCH_BYTES`, `BENCH_CONCURRENCY`, `BENCH_STARTUPS`). Output JSON is written to `tmp/results/` by default (override with `--out <path>`).
