// Public health routes only. No API token, package, account identifier or global curl configuration.
import { mkdir, writeFile } from 'node:fs/promises'
import { devNull } from 'node:os'
import { hostedOrigin } from './npm-checks'

const origin = hostedOrigin(process.env.FLAREHOUSE_BENCH_ORIGIN)
const sites = [
  { site: 'flarehouse', url: origin + '/healthz' },
  { site: 'npmjs', url: 'https://registry.npmjs.org/-/ping' },
]
const start = new Date().toISOString()
const curl = Bun.which('curl')
if (!curl) throw new Error('Install curl to check IPv4 and IPv6 connectivity.')
const fields = '%{http_code} %{time_namelookup} %{time_connect} %{time_appconnect} %{time_total}'
const roundMs = (seconds: number) => Number((1000 * seconds).toFixed(2))

async function probe(binary: string, { site, url }: (typeof sites)[number], family: 4 | 6) {
  const proc = Bun.spawn(
    [
      binary,
      '-q',
      '-' + family,
      '--proto',
      '=https',
      '--silent',
      '--connect-timeout',
      '4',
      '--max-time',
      '6',
      '--output',
      devNull,
      '--write-out',
      fields,
      url,
    ],
    { env: { PATH: process.env.PATH }, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 8000 },
  )
  const [exit, stats] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
  const [status, dns, connected, tls, total] = stats.trim().split(' ').map(Number)
  if (exit !== 0 || status !== 200 || ![dns, connected, tls, total].every(Number.isFinite))
    return { site, family, ok: false, exit, status: status || null }
  return {
    site,
    family,
    ok: true,
    exit,
    status,
    dnsMs: roundMs(dns),
    connectMs: roundMs(connected),
    tlsMs: roundMs(tls),
    totalMs: roundMs(total),
  }
}

const samples: Array<Awaited<ReturnType<typeof probe>>> = []
for (let i = 0; i < 3; i++) {
  const rows = await Promise.all(sites.flatMap((site) => [probe(curl, site, 4), probe(curl, site, 6)]))
  samples.push(...rows)
}
const report = {
  start,
  finish: new Date().toISOString(),
  connectTimeoutSeconds: 4,
  totalTimeoutSeconds: 6,
  samples,
}
await mkdir('tmp/results', { recursive: true })
await writeFile('tmp/results/network.json', JSON.stringify(report, null, 2) + '\n')
console.table(samples)
if (sites.some((s) => !samples.some((r) => r.site === s.site && r.ok))) process.exitCode = 1
