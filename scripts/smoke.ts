import { randomSecret } from '../src/core/access'
import { startLocal } from '../src/local'
import { formats, type Format } from '../src/contract'

const selected = process.argv.slice(2)
const targets = selected.length ? selected : [...formats, 'mcp']
const key = randomSecret()
const test = startLocal(':memory:', key)
const results: { suite: string; elapsedMs: number; passed: boolean }[] = []
try {
  for (const target of targets) {
    if (!formats.includes(target as Format) && !['mcp', 'npm-large'].includes(target))
      throw new Error('Unknown suite')
    const response = await fetch(test.url + '/api/tokens', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Local smoke ' + target,
        expiresAt: new Date(Date.now() + 15 * 60000).toISOString(),
        grants: [
          {
            format: target === 'mcp' ? '*' : target === 'npm-large' ? 'npm' : target,
            pattern: '*',
            actions: target === 'mcp' ? ['read'] : ['read', 'publish', 'manage'],
          },
        ],
      }),
    })
    if (!response.ok) throw new Error('Test token creation failed ' + response.status)
    const { token } = (await response.json()) as { token: string }
    const start = performance.now()
    const child = Bun.spawn([process.execPath, 'scripts/smoke/' + target + '.ts'], {
      env: {
        ...process.env,
        FLAREHOUSE_URL: test.url,
        FLAREHOUSE_TOKEN: token,
        FLAREHOUSE_OWNER_TOKEN: undefined,
      },
      stdout: 'inherit',
      stderr: 'inherit',
      stdin: 'ignore',
    })
    const passed = (await child.exited) === 0
    results.push({ suite: target, elapsedMs: Math.round(performance.now() - start), passed })
  }
  console.table(results)
  if (results.some((x) => !x.passed)) process.exitCode = 1
} finally {
  await test.close()
}
