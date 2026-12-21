# Flarehouse on Cloudflare vs npmjs.org

The [follow-up benchmark](locked-installs.md) retests both registries after a change to token verification and compares client network settings. The measurements below describe the initial deployment.

**npmjs.org was faster for clean installs from Santiago.** For the same three pinned packages, median frozen installs with empty client caches took 170 ms longer with Bun (+31%) and 182 ms longer with npm (+37%) against Flarehouse. Bun's warm reinstalls took about 12 ms on both. The [loopback comparison](performance.md) measures a different network path. For a Bun-based build, preserving a trusted per-project package cache and a frozen lockfile helps substantially.

On December 21, 2026 a single macOS arm64 machine ran Bun 1.5.0 and npm 10.9.4 against two live HTTPS endpoints. Flarehouse used a Worker on `workers.dev` and a private Standard R2 bucket in [Eastern North America](https://developers.cloudflare.com/r2/reference/data-location/). The public endpoint was [registry.npmjs.org](https://registry.npmjs.org/). All direct reads with an edge identifier reported Santiago (SCL). Flarehouse verified a scoped credential on each request. npmjs.org served public content anonymously. These results apply to this workload, client, region and time window.

## Installs on the default deployment

Times in milliseconds. Each row has 24 paired trials, alternating the first registry. Medians and p95s use nearest rank. The last column counts pairs where the Flarehouse run took longer. [All samples and integrity hashes](benchmarks/cloudflare-npm.json) include the slowest observations. A p95 here is the second slowest observation.

| Install mode           | Flarehouse p50 | npmjs.org p50 | Flarehouse p95 | npmjs.org p95 | Slower pairs |
| ---------------------- | -------------: | ------------: | -------------: | ------------: | -----------: |
| Bun frozen, empty      |          714.4 |         544.0 |         1084.4 |         786.4 |        20/24 |
| npm ci, empty          |          673.7 |         492.1 |         1032.5 |         858.6 |        21/24 |
| Bun frozen, warm       |           12.1 |          12.2 |           36.9 |          50.2 |        10/24 |
| npm ci, warm           |          681.2 |         295.8 |          845.3 |         317.0 |        24/24 |
| Bun without a lockfile |         1130.4 |         672.7 |         1689.1 |        1206.3 |        23/24 |
| npm without a lockfile |         1888.4 |         778.5 |         2342.8 |        1586.8 |        23/24 |

The 288 timed installs used three packages with no runtime dependencies, totaling 4,595,063 compressed bytes. The clients used separate temporary homes, project directories, cache paths and credentials. Measurements include process startup, extraction and exit on each registry. Lifecycle scripts, funding, update checks and audits were disabled. Name, version and lockfile checks ran outside the timer.

- **Empty** starts with an existing lockfile, an empty client cache and no `node_modules`. The clients run `bun install --frozen-lockfile` or `npm ci`.
- **Warm** retains that client cache and removes `node_modules`. In a [separate npm cache check](benchmarks/cloudflare-diagnostics.json), the public repeat used zero archive GETs, and the private repeat used three. An offline repeat succeeded for npmjs.org and failed with `ENOTCACHED` for Flarehouse. Flarehouse serves downloads with `Cache-Control: private, no-store`. The Worker can reuse verified bytes internally after authorization. Client caches behave differently, and no server can recall a copy already downloaded.
- **Without a lockfile** removes both the lockfile and client cache. The clients run `bun install` or `npm install` with exact versions. The private fixture has one version per package while npmjs.org has full histories. This case includes metadata fetches and resolution.

## HTTPS reads and access checks

Read times are in milliseconds through receipt of the decoded response body. Measurements used a reusable connection pool and one untimed warm-up round. The benchmark compared each archive byte for byte with its pinned upstream copy after stopping the timer. Version metadata must identify the same package, version, SHA-512 integrity and registry-specific download address. The private response was 3,695 bytes and the public response was 4,018 bytes.

| Read                               | Flarehouse p50 | npmjs.org p50 | Flarehouse p95 | npmjs.org p95 |
| ---------------------------------- | -------------: | ------------: | -------------: | ------------: |
| fflate version metadata            |          378.2 |          14.7 |          429.9 |          27.0 |
| semver 7.8.6 · 33,566 bytes        |          202.5 |          17.5 |          221.3 |          25.0 |
| fflate 0.8.4 · 184,029 bytes       |          211.8 |          22.6 |          264.8 |          34.7 |
| TypeScript 5.9.3 · 4,377,468 bytes |          343.2 |         154.3 |          512.5 |         204.6 |

All 72 timed archive requests per registry reported cache hits. Flarehouse reported `X-Flarehouse-Cache` and npmjs.org reported `CF-Cache-Status`. In three separate first requests before the timed run, the private cache missed once per archive. Full downloads took 784, 752 and 990 ms in increasing size order. These are single observations. The public CDN was already in use. A separate pass against the private registry verified exact 128-byte range responses, empty `304` responses with an ETag, and denial of anonymous access after warming the cache.

The default Worker returned `/healthz` in 17.3 ms at the median. An authenticated `/npm/-/ping`, which reads one token record in R2, took 204.7 ms. The median time to response headers for a cached TypeScript archive was 202.2 ms versus 17.6 ms for public npm. Metadata adds a second trip to R2. The results point to the distance to authoritative storage as the main cost of private reads. These are separate requests, so subtracting their medians does not directly measure the internal R2 call.

For the default benchmark window, [Cloudflare analytics](benchmarks/cloudflare-diagnostics.json) reported **661 Worker requests, zero Worker errors and 810 R2 GetObject operations**. The Worker CPU p50 was 1.62 ms and p95 was 2.98 ms. Wall time p50 was 209.8 ms and p95 was 396.7 ms. These time-window aggregates include warm-ups, checks and installer traffic. They use Workers and [R2 analytics](https://developers.cloudflare.com/r2/platform/metrics-analytics/) with adaptive sampling, so they can differ from exact client counts. A separate operator listing accounts for the ListObjects entry. They measure neither an invoice nor sustained capacity.

The initial uploads of semver, fflate and TypeScript took 1,615 ms, 1,499 ms and 3,577 ms respectively. These were three individual authenticated npm protocol PUTs to the private Worker. No upload to the public registry was attempted. A separate publisher credential was revoked immediately after seeding.

## Worker placement experiment

A second [24-pair run](benchmarks/cloudflare-placement.json) tested an explicit [Cloudflare Placement Hint](https://developers.cloudflare.com/workers/configuration/placement/#configure-explicit-placement-hints) near `aws:us-east-1` on the same Worker. All 144 timed private-side HTTP probes reported `cf-placement: remote-IAD` with SCL ingress. The bucket, code, policy and packages stayed the same. Both registries still reported 72 archive cache hits each.

| Operation (ms)      | Default p50 | U.S. East p50 | Default p95 | U.S. East p95 |
| ------------------- | ----------: | ------------: | ----------: | ------------: |
| Health check        |        17.3 |         161.4 |        30.2 |         268.8 |
| Authenticated ping  |       204.7 |         241.1 |       222.7 |         502.5 |
| Version metadata    |       378.2 |         308.6 |       429.9 |         423.4 |
| TypeScript download |       343.2 |        1085.2 |       512.5 |        1562.2 |
| Bun frozen, empty   |       714.4 |        1400.6 |      1084.4 |        1950.1 |
| npm ci, empty       |       673.7 |        1366.3 |      1032.5 |        1891.1 |
| Bun, no lockfile    |      1130.4 |        1843.1 |      1689.1 |        2167.3 |
| npm, no lockfile    |      1888.4 |        2270.0 |      2342.8 |        2796.9 |

**Keep the default edge placement for this workload.** Running nearer storage improved median version metadata latency, but the longer path for archive bytes cost more on downloads and clean installs. The public control's empty-cache Bun median changed from 544.0 to 534.5 ms. The two configurations ran in successive time windows. Treat this as a deployment choice for this single client, with normal network variability. A U.S. East CI runner could behave differently.

For the next performance experiment, preserve immediate revocation. Measure permission checks and mutable metadata from the actual build region before moving storage or changing the authorization model.

## Final state

The Worker returned to its default placement. The benchmark used separate, expiring read and publish credentials for the three names. The private origin rejected the revoked reader even on an archive that had just hit the cache. The three package records and their three matching content objects were removed from the dedicated bucket. After a cache epoch change, a new authorized reader saw `404` for all six package and archive URLs. That reader was revoked too. The final authenticated catalog, token list and R2 object listing were empty. Public bucket access remained disabled.

## Repeat safely

Use a dedicated test registry you control. The [hosted command](../scripts/bench/hosted-npm.ts) only reads existing fixtures. The [local comparison](../scripts/bench/public-npm.ts) still writes only to loopback. Neither command publishes to npmjs.org.

1. On an authorized disposable instance, prepare the three unmodified npm archives pinned in `bun.lock` with one version per name. The [shared fixture loader](../scripts/bench/npm-clients.ts) checks public package metadata and archive digests. Keep the publishing credential separate and revoke it before measuring. Use a new instance if those names already exist.
2. Issue a short-lived reader with three separate npm grants for `semver`, `fflate` and `typescript`. Use exactly `read` for each. Set `FLAREHOUSE_BENCH_ORIGIN` to the trusted HTTPS origin, with no path or trailing slash. Inject the reader into `FLAREHOUSE_BENCH_TOKEN` from a secret manager. Keep owner credentials out of the environment.
3. In a trusted checkout run `bun install --frozen-lockfile` and `bun run bench:hosted-npm`. Set `BENCH_HOSTED_ROUNDS=1` for a quick check or use the default of 24. The output is `tmp/results/hosted-npm.json`. Require `completed: "all"` before using the results. These runs transfer substantial data from both sites.
4. Revoke the reader and repeat a previously warm read to verify denial. Dispose of the isolated test data. When resetting or replacing a backing store, [rotate the cache epoch](self-host.md#recovery) before reusing the origin.

No private product package, dependency tree or credential appears in the sample data. Product CI, other regions, high concurrency, long-run availability and monthly cost still need separate measurement. See the [staging gates](benchmarks.md#proposed-staging-gates).
