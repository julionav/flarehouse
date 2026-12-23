# Blood server benchmarks

Loopback benchmarks for the native **Blood** Flarehouse server (`blood/`, compiled with `blood 0.0.19`, `--release --opt 3 --lto thin`) running against real on-disk SQLite storage with scoped bearer tokens and full response/byte verification.

- **Date:** December 23, 2026
- **Host:** Apple M4 Max (16 cores, 128 GiB RAM), macOS 26.6.2 (`arm64`)
- **Compiler:** Blood `0.0.19` (`#54f5e63e`)
- **Harness:** [`scripts/bench-compare.ts`](../scripts/bench-compare.ts)
- **Workload:** 75 operations across all 8 package formats (npm, Cargo, PyPI, OCI, Maven, NuGet, Go, Generic), MCP JSON-RPC tools & resources, console API, HTTP range/HEAD/304, and auth rejection — **7,092 timed samples, 0 errors**
- **Raw JSON:** [`docs/benchmarks/blood.json`](benchmarks/blood.json)

## Headline metrics

| Metric                                      |                                                               Value |
| ------------------------------------------- | ------------------------------------------------------------------: |
| **Standalone binary size**                  |                                        6.11 MiB (`6,403,213` bytes) |
| **Cold startup (p50, 5 trials)**            | 37.18 ms (`37.04–37.24 ms` warm dyld; `477.26 ms` first cold spawn) |
| **Idle memory (RSS)**                       |                                                            5.92 MiB |
| **Post-load memory (RSS)**                  |                                                           13.03 MiB |
| **Peak concurrent metadata (`c=8`)**        |               158,138 ops/s (Cargo, p50 `0.045 ms`, p95 `0.067 ms`) |
| **Peak concurrent 16 KiB download (`c=8`)** |               111,399 ops/s (Cargo, p50 `0.069 ms`, p95 `0.091 ms`) |
| **Peak publish (`c=1`)**                    |              10,333 ops/s (Generic, p50 `0.089 ms`, p95 `0.131 ms`) |
| **Errors across 7,092 samples**             |                                                                   0 |

## Package format throughput & latency (16 KiB payloads)

Each publish writes a fresh package (`12` samples, `c=1`). Metadata and repeat downloads run `120` samples at `c=1` and `c=8`. Every download verifies exact payload bytes.

### Concurrent reads (`c=8`, 120 samples each)

| Format      | Operation |   ops/s | p50 (ms) | p95 (ms) | p99 (ms) |  Bytes |
| ----------- | --------- | ------: | -------: | -------: | -------: | -----: |
| **npm**     | metadata  |  56,227 |    0.116 |    0.369 |    0.453 |    502 |
| **npm**     | download  |  74,344 |    0.102 |    0.124 |    0.146 | 16,730 |
| **Cargo**   | metadata  | 158,138 |    0.045 |    0.067 |    0.096 |    160 |
| **Cargo**   | download  | 111,399 |    0.069 |    0.091 |    0.099 | 16,702 |
| **PyPI**    | metadata  | 138,875 |    0.053 |    0.083 |    0.115 |    430 |
| **PyPI**    | download  |  76,126 |    0.071 |    0.517 |    0.544 | 17,258 |
| **OCI**     | metadata  | 123,759 |    0.060 |    0.082 |    0.088 |    383 |
| **OCI**     | download  | 107,355 |    0.071 |    0.091 |    0.105 | 16,384 |
| **Maven**   | metadata  | 145,366 |    0.053 |    0.074 |    0.080 |    341 |
| **Maven**   | download  | 107,059 |    0.072 |    0.091 |    0.099 | 16,498 |
| **NuGet**   | metadata  | 147,481 |    0.054 |    0.065 |    0.081 |     22 |
| **NuGet**   | download  |  81,416 |    0.070 |    0.450 |    0.471 | 16,863 |
| **Go**      | metadata  | 140,003 |    0.055 |    0.083 |    0.086 |      7 |
| **Go**      | download  | 109,248 |    0.070 |    0.088 |    0.102 | 17,008 |
| **Generic** | metadata  | 151,030 |    0.051 |    0.070 |    0.073 |    395 |
| **Generic** | download  | 100,233 |    0.067 |    0.146 |    0.171 | 16,384 |

### Publish (`c=1`, 12 fresh packages per format)

| Format      |  ops/s | p50 (ms) | p95 (ms) |  Bytes |
| ----------- | -----: | -------: | -------: | -----: |
| **npm**     |  3,244 |    0.219 |    1.175 | 16,730 |
| **Cargo**   |  5,306 |    0.164 |    0.390 | 16,702 |
| **PyPI**    |  6,700 |    0.133 |    0.260 | 17,258 |
| **OCI**     |  2,258 |    0.421 |    0.671 | 16,384 |
| **Maven**   |  2,383 |    0.422 |    0.457 | 16,498 |
| **NuGet**   |  9,040 |    0.099 |    0.181 | 16,863 |
| **Go**      |  1,647 |    0.592 |    0.672 | 17,008 |
| **Generic** | 10,333 |    0.089 |    0.131 | 16,384 |

### Sequential reads (`c=1`, 120 samples; first download 12 samples)

| Format      | First download (ops/s · p50) | Metadata (ops/s · p50) | Repeat download (ops/s · p50) |
| ----------- | ---------------------------: | ---------------------: | ----------------------------: |
| **npm**     |            10,846 · 0.090 ms |      12,379 · 0.079 ms |             11,526 · 0.076 ms |
| **Cargo**   |            12,853 · 0.074 ms |      16,646 · 0.054 ms |             25,417 · 0.030 ms |
| **PyPI**    |            23,140 · 0.042 ms |      28,301 · 0.035 ms |             24,734 · 0.040 ms |
| **OCI**     |            22,749 · 0.043 ms |      26,582 · 0.037 ms |             24,584 · 0.040 ms |
| **Maven**   |            17,376 · 0.051 ms |      28,420 · 0.035 ms |             21,670 · 0.040 ms |
| **NuGet**   |            24,161 · 0.041 ms |      27,968 · 0.035 ms |             24,135 · 0.041 ms |
| **Go**      |            23,760 · 0.042 ms |      28,305 · 0.035 ms |             24,465 · 0.040 ms |
| **Generic** |            12,523 · 0.041 ms |      27,991 · 0.035 ms |             24,865 · 0.039 ms |

## MCP, Console, HTTP & Auth operations (`c=1`)

| Operation                      | Samples |  ops/s | p50 (ms) | p95 (ms) | p99 (ms) |
| ------------------------------ | ------: | -----: | -------: | -------: | -------: |
| `MCP list_versions`            |     120 | 28,731 |    0.034 |    0.038 |    0.043 |
| `MCP read_file`                |     120 | 28,645 |    0.034 |    0.038 |    0.041 |
| `MCP list_files`               |     120 | 28,288 |    0.035 |    0.040 |    0.044 |
| `deployment health`            |     120 | 28,008 |    0.035 |    0.039 |    0.058 |
| `MCP get_install_instructions` |     120 | 27,998 |    0.035 |    0.040 |    0.042 |
| `MCP tools/list`               |     120 | 27,937 |    0.035 |    0.041 |    0.043 |
| `MCP get_package`              |     120 | 26,659 |    0.037 |    0.040 |    0.044 |
| `npm install-v1`               |     120 | 26,375 |    0.037 |    0.041 |    0.048 |
| `artifact 304`                 |     120 | 26,350 |    0.036 |    0.044 |    0.067 |
| `artifact HEAD`                |     120 | 25,923 |    0.038 |    0.043 |    0.047 |
| `auth forbidden (403)`         |     120 | 25,910 |    0.038 |    0.044 |    0.064 |
| `console tokens list`          |     120 | 25,850 |    0.037 |    0.055 |    0.060 |
| `MCP registry_info`            |     120 | 25,581 |    0.039 |    0.042 |    0.043 |
| `byte range` (128 B)           |     120 | 25,176 |    0.039 |    0.045 |    0.068 |
| `auth denied (401)`            |     120 | 24,449 |    0.036 |    0.046 |    0.074 |
| `console detail`               |     120 | 23,608 |    0.036 |    0.078 |    0.083 |
| `session (token auth)`         |     120 | 23,523 |    0.040 |    0.063 |    0.073 |
| `MCP list_packages`            |     120 | 22,992 |    0.043 |    0.046 |    0.058 |
| `MCP compare_versions`         |     120 | 10,671 |    0.036 |    0.090 |    1.251 |
| `MCP integrity`                |     120 |  9,843 |    0.046 |    0.082 |    1.197 |
| `MCP resources/read`           |     120 |  9,163 |    0.039 |    0.054 |    4.166 |
| `MCP search`                   |     120 |  9,106 |    0.039 |    0.066 |    4.137 |
| `MCP resolve_dependencies`     |     120 |  8,747 |    0.037 |    0.058 |    4.154 |
| `MCP resources/list`           |     120 |  6,301 |    0.049 |    0.081 |    4.039 |
| `console catalog`              |     120 |  5,318 |    0.094 |    1.238 |    1.253 |
| `tag + untag cycle`            |      30 |  1,831 |    0.542 |    0.569 |    0.603 |
| `yank + restore cycle`         |      30 |  1,792 |    0.545 |    0.577 |    0.832 |

## Formal verification & sanitizer suite

The Blood implementation includes an executable specification and property/fuzz suite in [`blood/verify_tests.blood`](../blood/verify_tests.blood) using Blood's `verify` package:

- `blood check --all-errors` — type, capability, and effect verification
- `blood test` — 16/16 tests including exhaustive state-machine proof (`Spec.explore`) and mutation gate (`verify.breaks`), plus 5 `verify.property` suites (3,000 randomized trials)
- `blood test verify_tests.blood -k "seeded" --seeds 0:100` — 100 deterministic seeds
- `blood test verify_tests.blood -k "tape fuzz" --fuzz 3s` — coverage-guided VM fuzzing (`14,784` cases, `0` failures)
- `blood test --guard`, `--asan`, `--ubsan`, `--tsan`, `--release` — all pass (`15/15` native tests each)
- `blood lint --dead --entry flarehouse.main ...` — `0` dead definitions

## Reproduce

Requires Blood `0.0.19+` (`blood` on `PATH`) and Bun `1.4.4+` to run the HTTP benchmark client and build web assets:

```sh
bun install --frozen-lockfile
bun run build:web
(cd blood && blood build --release --opt 3 --lto thin -o ./flarehouse-blood)
bun run bench:blood
```

Workload parameters can be tuned via environment variables (`BENCH_N`, `BENCH_WRITES`, `BENCH_BYTES`, `BENCH_CONCURRENCY`, `BENCH_STARTUPS`). Output JSON is written to `tmp/results/compare-blood.json` by default (override with `--out <path>`).
