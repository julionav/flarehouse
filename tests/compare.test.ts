import { describe, it, expect } from 'vitest'
import { normalize, summarize } from '../scripts/bench/npm-compare'

function trial(time: number, bytes = 1024) {
  return normalize({
    results: [{ scenario: 'metadata', section: 'http', p50Ms: time, p95Ms: time + 1, bytes, samples: 120 }],
  })
}
describe('npm comparison', () => {
  it('preserves per-run timings and compares medians even under a large outlier', () => {
    const rows = summarize({
      baseline: [trial(6), trial(8), trial(2), trial(100)],
      updated: [trial(1), trial(2), trial(2), trial(3)],
    })
    expect(rows).toEqual([
      {
        backend: 'bun-sqlite-memory',
        scenario: 'metadata',
        samplesPerRun: 120,
        bytes: 1024,
        baseline: { p50: [6, 8, 2, 100], p95: [7, 9, 3, 101] },
        updated: { p50: [1, 2, 2, 3], p95: [2, 3, 3, 4] },
        speedup: 3.5,
      },
    ])
  })
  it('skips a ratio when a measured time rounds to zero', () => {
    expect(summarize({ baseline: [trial(1)], updated: [trial(0)] })[0].speedup).toBeNull()
  })
  it('rejects different response lengths, unpaired cases and incomplete timing data', () => {
    expect(() => summarize({ baseline: [trial(3)], updated: [trial(1, 512)] })).toThrow()
    expect(() => summarize({ baseline: [trial(3)], updated: [] })).toThrow()
    expect(() =>
      normalize({
        target: 'bun-sqlite-disk',
        count: 12,
        results: [{ versions: 3, scenario: 'full', p50: 1 }],
      }),
    ).toThrow()
  })
})
