// Compare two trusted, compatible source trees under the same dependencies,
// fixtures and Wrangler config. Private state and credentials stay out of the run.
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'

type Trial = {
  scenario: string
  versions?: number
  storedBytes?: number
  responseBytes?: number
  section?: 'adapter' | 'http'
  samples?: number
  bytes?: number
  p50?: number
  p95?: number
  p50Ms?: number
  p95Ms?: number
}
type Suite = { target?: string; count?: number; results: Trial[] }
type Row = {
  backend: string
  scenario: string
  versions?: number
  samplesPerRun: number
  responseBytes?: number
  storedBytes?: number
  bytes?: number
}
type Result = Row & { p50: number; p95: number }
type Revision = 'baseline' | 'updated'
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export function normalize(suite: Suite): Result[] {
  return suite.results.map((row) => {
    const hist = row.versions !== undefined
    const backend = hist ? suite.target : row.section === 'http' ? 'bun-sqlite-memory' : 'bun-no-storage'
    const samplesPerRun = row.samples ?? suite.count
    const p50 = row.p50 ?? row.p50Ms
    const p95 = row.p95 ?? row.p95Ms
    assert.ok(
      backend &&
        samplesPerRun &&
        p50 !== undefined &&
        p95 !== undefined &&
        p50 >= 0 &&
        Number.isFinite(p95) &&
        p95 >= p50,
    )
    return {
      backend,
      scenario: row.scenario,
      samplesPerRun,
      ...(hist
        ? { versions: row.versions, storedBytes: row.storedBytes, responseBytes: row.responseBytes }
        : { bytes: row.bytes }),
      p50,
      p95,
    }
  })
}

export function summarize(runs: Record<Revision, Result[][]>) {
  const all = [...runs.baseline, ...runs.updated]
  assert.ok(runs.baseline.length > 0 && runs.baseline.length === runs.updated.length)
  assert.ok(all[0].length && all.every((rows) => rows.length === all[0].length))
  return all[0].map(({ p50: firstMedian, p95: firstTail, ...expected }, index) => {
    assert.ok(firstMedian >= 0 && firstTail >= firstMedian, 'Invalid latency percentiles')
    const collect = (rows: Result[][]) => {
      const p50: number[] = []
      const p95: number[] = []
      for (const run of rows) {
        const { p50: a, p95: b, ...spec } = run[index]
        assert.deepEqual(spec, expected, 'Incompatible timing cases or response byte counts')
        p50.push(a)
        p95.push(b)
      }
      return { p50, p95 }
    }
    const baseline = collect(runs.baseline)
    const updated = collect(runs.updated)
    // Sub-microsecond operations can round to zero. Preserve the observations
    // and avoid reporting a ratio beyond the resolution of the timer.
    const before = median(baseline.p50)
    const after = median(updated.p50)
    const speedup = before > 0 && after > 0 ? Number((before / after).toFixed(2)) : null
    return { ...expected, baseline, updated, speedup }
  })
}

async function measure(cwd: string, home: string) {
  async function run(cmd: string[]) {
    const proc = Bun.spawn(cmd, {
      cwd,
      env: { PATH: process.env.PATH, HOME: home, WRANGLER_SEND_METRICS: 'false', CI: 'true' },
      stdout: 'pipe',
      stderr: 'pipe',
      stdin: 'ignore',
    })
    const [exit, stdout] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).arrayBuffer(),
    ])
    assert.equal(
      exit,
      0,
      'Failed ' +
        cmd.slice(0, 2).join(' ') +
        '. Run the corresponding benchmark individually for diagnostics.',
    )
    return stdout
  }
  const local = JSON.parse(await run([process.execPath, 'scripts/bench/npm-history.ts', '--json']))
  const reads = JSON.parse(await run([process.execPath, 'scripts/bench/npm-reads.ts', '--json']))
  const workerFile = join(cwd, 'tmp/results/worker-history.json')
  await rm(workerFile, { force: true })
  await run(['node', 'scripts/worker-local.mjs', 'npm-history'])
  const worker = await Bun.file(workerFile).json()
  return [...normalize(local), ...normalize(worker), ...normalize(reads)]
}

async function main() {
  const source = process.env.BENCH_BASELINE
  assert.ok(source, 'Set BENCH_BASELINE to a trusted earlier Flarehouse checkout')
  const baseline = await realpath(source)
  const current = await realpath('.')
  assert.notEqual(current, baseline, 'Choose a separate checkout for the baseline')
  const pairs = Number(process.env.BENCH_PAIRS ?? 4)
  assert.ok(
    Number.isInteger(pairs) && pairs >= 2 && pairs <= 12 && pairs % 2 === 0,
    'Use an even count of 2–12 pairs',
  )
  await mkdir('tmp/results', { recursive: true })
  const dir = await mkdtemp('tmp/compare-')
  const root = await realpath(dir)
  try {
    const home = join(root, 'home')
    await mkdir(home, { mode: 0o700 })
    for (const rev of ['baseline', 'updated'] as const) {
      const target = join(root, rev)
      await mkdir(target)
      for (const entry of ['package.json', 'wrangler.jsonc', 'scripts', 'dist', 'src']) {
        const path = entry === 'src' && rev === 'baseline' ? baseline : current
        await cp(join(path, entry), join(target, entry), { recursive: true })
      }
    }
    const order: Revision[] = []
    const runs: Record<Revision, Result[][]> = { baseline: [], updated: [] }
    for (let i = 0; i < pairs; i++) {
      const revisions: Revision[] = i % 2 ? ['updated', 'baseline'] : ['baseline', 'updated']
      for (const rev of revisions) {
        process.stdout.write('Pair ' + (i + 1) + ' of ' + pairs + ' · ' + rev + '\n')
        order.push(rev)
        runs[rev].push(await measure(join(root, rev), home))
      }
    }
    const results = summarize(runs)
    const samples = results.reduce((n, row) => n + row.samplesPerRun * order.length, 0)
    const report = {
      date: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      bun: Bun.version,
      order,
      method: 'Milliseconds. Speedup is median baseline p50 divided by median updated p50.',
      samples,
      results,
    }
    const output = 'tmp/results/npm-before-after.json'
    await Bun.write(output, JSON.stringify(report, null, 2) + '\n')
    process.stdout.write('Verified ' + samples + ' timings. Wrote ' + output + '\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
if (import.meta.main) await main()
