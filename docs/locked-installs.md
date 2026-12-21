# Frozen installs on a private Worker

**A network setting cut Flarehouse's median Bun install by 31%, from 697 to 480 ms.** That finished 83 ms ahead of Bun's default install against npmjs.org. With the same setting on both sides, npmjs.org finished in 281 ms and won every pair. For npm CLI, the default private install took 661 ms against 528 ms on the public registry.

Use this for a reviewed Bun lockfile on a POSIX runner where the first network route often stalls.

```sh
BUN_CONFIG_CONNECT_ATTEMPT_DELAY_MS=0 bun install --frozen-lockfile --ignore-scripts
```

[Bun normally waits up to 250 ms](https://bun.com/docs/runtime/networking/dns) before trying another address. A zero delay lets Bun try up to four immediately. This can open extra connections. Measure it per runner and keep the usual command where there is no benefit. The environment setting applies only to this invocation. TLS validation, the existing scoped `.npmrc`, frozen lockfile integrity and server permission checks all remain active. Scripts stayed disabled in every trial.

## The same three packages

A macOS arm64 machine in Santiago ran Bun 1.5.0, npm 10.9.4 and Node 22.22.0 on December 21, 2026. The Cloudflare Worker used default placement and the existing private Standard R2 bucket in eastern North America. We compared scoped access to private copies of semver 7.8.6, fflate 0.8.4 and TypeScript 5.9.3 against anonymous HTTPS access to the same versions on npmjs.org. Together they contain 4,595,063 compressed bytes and have no runtime dependencies.

Times are **median / p95 in milliseconds**. Every cell has 24 samples. Each row compares the two registries with identical client settings.

| Client setting                      |    Flarehouse |      npmjs.org | Flarehouse faster |
| ----------------------------------- | ------------: | -------------: | ----------------: |
| Bun default                         | 697.1 / 988.5 |  562.7 / 755.8 |           2 of 24 |
| Bun racing addresses                | 480.2 / 739.8 |  280.8 / 448.4 |           0 of 24 |
| npm ci default                      | 660.7 / 918.5 | 528.1 / 1085.5 |           3 of 24 |
| npm ci with a separate V8 directory | 686.1 / 993.0 |  488.6 / 686.0 |           1 of 24 |

In the [full samples](benchmarks/cloudflare-locked.json), racing addresses beat the private Bun default in 22 pairs and the public Bun default in 18 pairs. [npm 10.9.4 already enables the Node compile cache](https://github.com/npm/cli/blob/v10.9.4/lib/cli.js). Both npm modes can reuse compiled npm code. The default uses [Node's normal directory](https://nodejs.org/api/module.html#module-compile-cache) inside the isolated trial's temporary root. The second mode sets `NODE_COMPILE_CACHE` to a separate directory per registry. Its first population is included. Directory isolation showed no consistent speed advantage. Each install still starts with an empty package download cache.

## One small package

The [semver-only run](benchmarks/cloudflare-locked-small.json) transferred 33,566 bytes per install. The same setting saved 246 ms on the private Bun median. It beat the private default in 24 pairs and the public default in 14. The matched comparison still favored the public registry on every pair.

| Client setting                      |    Flarehouse |     npmjs.org | Flarehouse faster |
| ----------------------------------- | ------------: | ------------: | ----------------: |
| Bun default                         | 506.0 / 659.5 | 318.5 / 386.3 |           0 of 24 |
| Bun racing addresses                | 259.9 / 333.9 |  69.2 / 150.5 |           0 of 24 |
| npm ci default                      | 467.1 / 518.6 | 279.0 / 403.9 |           0 of 24 |
| npm ci with a separate V8 directory | 465.1 / 571.5 | 281.4 / 437.2 |           0 of 24 |

## Mixed registries

This workload used unscoped semver and fflate from Flarehouse and `@esbuild/darwin-arm64@0.28.2` from npmjs.org. The control installed all three from npmjs.org. The public binary accounts for 4,434,422 of 4,652,017 bytes in either case. Both clients verified the expected source in the lockfile. This test exercises parallel downloads from two origins. In a product, prefer [a private scope](npm.md#client-configuration) for the private names.

The first npm setup routed the public archive to the private default registry, which returned 403. We used [npm's registry host setting](https://docs.npmjs.com/cli/v10/using-npm/config/#replace-registry-host) with `never` on both sides for this workload. A two-origin loopback check also confirmed that Bun and npm sent the token only to the designated private server.

During the [first mixed run](benchmarks/cloudflare-mixed-partial.json), Bun finished all 24 rounds. The private-plus-public median was 1,712 ms, compared with 2,178 ms for the all-public default. With racing enabled the order reversed, at 2,388 ms versus 1,862 ms. npm failed in the first timed round. The public archive had arrived, while two sockets to the private host were still waiting for an IPv6 connection. Separate probes to both sites timed out over IPv6 and connected over IPv4. We retained the completed Bun samples and excluded this incomplete run from the main tables.

The [complete mixed rerun](benchmarks/cloudflare-locked-mixed.json) repeated all modes. For npm on both origins we used [Node address selection](https://nodejs.org/api/net.html#socketconnectoptions-connectlistener) with IPv4 first and a two-second timeout per attempt. This change was local to the benchmark children and left IPv6 fallback available. Bun used the original settings. One-minute system load varied from 14.4 to 49.2, compared with 8.6 to 15.3 in the three-package run. The host and network were busy. The two-registry npm median was lower by 24 ms, but each side won twelve pairs. We would not rely on a speed advantage here.

| Client setting                                     |           Mixed |   All npmjs.org | Mixed faster |
| -------------------------------------------------- | --------------: | --------------: | -----------: |
| Bun default                                        | 1587.2 / 4497.2 | 1453.9 / 4647.9 |     11 of 24 |
| Bun racing addresses                               | 1320.0 / 3401.7 | 1277.8 / 4253.4 |     14 of 24 |
| npm ci with IPv4 first                             |   687.4 / 988.8 |  711.4 / 1592.8 |     12 of 24 |
| npm ci with IPv4 first and a separate V8 directory |   693.5 / 847.4 |  670.3 / 1099.6 |      9 of 24 |

## What happens at the Worker

The [authorization change](../src/core/access.ts) reuses an immutable parsed record only after a matching verifier and a fresh [R2 upload version](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/) check. Changed versions require a fresh record read. A missing token, an expired token or an unavailable store cannot authorize a download. R2 [strongly consistent deletion](https://developers.cloudflare.com/r2/reference/consistency/) applies directly. There is no timer for trusting old permissions. The Worker still performs one authoritative lookup on each normal credential check.

A short before-and-after experiment used 20 timed reads per endpoint in consecutive windows. The median authenticated ping fell from 206.6 to 172.5 ms. The small cached archive went from 213.3 to 191.8 ms. In the first window Cloudflare reported 89 GetObject operations. In the second it reported 17 GetObject and 71 HeadObject operations. Analytics are sampled window totals. They confirm use of the metadata path. They cannot establish a fixed latency saving or a reduction in billable operation count.

A separate check alternated first use of a newly issued token and use of an established one for 24 pairs with identical grants. The ping medians were 409.0 and 194.6 ms, respectively. The established token was faster in all pairs. Freshly written storage objects and Worker reuse both influence this comparison. It does not isolate the effect of HEAD. [Timing samples, Cloudflare counters and access checks](benchmarks/cloudflare-verification.json) include both experiments.

The [live HTTPS reads](benchmarks/cloudflare-reads.json) used a reusable connection pool with one warm-up. All 72 timed archives on each registry reported edge hits in Santiago. Every downloaded archive matched its counterpart byte for byte. These numbers cover the entire decoded response.

| Read                    | Flarehouse median / p95 | npmjs.org median / p95 |
| ----------------------- | ----------------------: | ---------------------: |
| fflate version metadata |           369.4 / 405.6 |            14.0 / 20.0 |
| semver                  |           192.9 / 215.0 |            18.1 / 26.7 |
| fflate                  |           205.0 / 219.5 |            23.2 / 40.8 |
| TypeScript              |           366.4 / 403.8 |          171.5 / 202.9 |

The public health endpoint took 14.0 ms and the authenticated ping took 189.9 ms at the median in this later run. The first response headers for TypeScript arrived in 192.0 ms on Flarehouse and 17.7 ms on npmjs.org. The distance to authoritative storage is the main remaining cost indicated by these probes. Recheck from the actual CI region. Cloudflare's [Durable Object location guide](https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint) also places a South America hint in eastern North America at the time of this test.

## Method and repeatability

The [benchmark](../scripts/bench/locked.ts) used four modes per client and rotated their order so each occupied each position once per four rounds. Each timed run spanned a fresh native process through exit. Client homes and credential settings were isolated, and each trial removed `node_modules` and the package cache. Untimed preparation generated the lockfiles. The benchmark checked the expected registry, version and original SHA-512 pin, verified the installed versions and required byte-identical lockfiles after frozen installs. There was no proxy or custom installer. Audit, funding and update checks were disabled to isolate installation. Run appropriate security checks separately in product CI.

Percentiles use nearest rank, so p95 is the second slowest observation. The percentages compare medians. Pair counts compare corresponding rounds. Each workload ran in its own time window on a shared host. Results describe this network and these packages. See [the original deployment](cloudflare-benchmark.md) for warm clients, unlocked resolution and the placement trial.

For a credential-free check on a new runner, set `FLAREHOUSE_BENCH_ORIGIN` to your trusted HTTPS origin, with no trailing slash. Run `bun run bench:network` with curl installed. It probes `/healthz` and the public npm ping three times per address family using direct connections, with no curl configuration, proxy environment, redirects or authentication. The [network samples](benchmarks/cloudflare-network.json) show cumulative time from the start through DNS, TCP, TLS and completion. All six IPv4 probes completed and all six IPv6 probes timed out here. This diagnosis applies to this runner and time window.

To repeat this on a dedicated test installation, use the [fixture and reader instructions](cloudflare-benchmark.md#repeat-safely). The hosted commands read existing fixtures only. Keep the owner key out of the environment and expect substantial network traffic. Start with `BENCH_HOSTED_ROUNDS=1` as a setup check, and use the default 24 for balanced trials.

```sh
bun run test:routing
bun run bench:locked
bun run bench:locked --small
BENCH_NODE_IPV4_FIRST=1 bun run bench:locked --mixed
bun run bench:hosted-npm --reads-only
```

Look in `tmp/results/` for `locked.json`, `locked-small.json`, `locked-mixed.json` and `hosted-reads.json`. Require a fresh timestamp, the intended trial count and `completed: "all"`. Revoke the reader and check denial on a warm archive before disposing of test data.

## Security checks and cleanup

The live Worker enforced grant scope for full, conditional, HEAD and range requests. It rejected a wrong secret for a valid ID, an unauthorized origin and cookie-only registry access. A valid reader obtained an exact byte range and an empty 304. After revocation, requests with the same credential immediately returned 401, the derived browser session failed and MCP denied further calls. An independently expiring reader lost access after its deadline. External responses stayed non-storable. Client-side files already installed are outside server control.

The final live check used both native clients with a valid read token, emptied each package cache and removed installed files, then repeated the commands after revocation. Both failed to authenticate. The three package records and three matching objects were removed after checking their identities and digests. After rotating the cache epoch, a fresh reader received 404 on all six URLs and anonymous requests still received 401. The verifier was revoked. The catalog, token list and R2 listing were empty, with public bucket access and preview URLs disabled. No product packages or account credentials are in the benchmark files.
