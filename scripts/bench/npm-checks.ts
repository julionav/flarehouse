import assert from 'node:assert/strict'
import type { Input, Site, Client } from './npm-clients'

// Only report known failure categories. npm diagnostics can include private URLs and credentials.
export function clientFailure(stderr: string, code: number) {
  const category = /\b(?:E401|E403|E404|E429|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENETUNREACH|EINTEGRITY)\b/.exec(
    stderr,
  )?.[0]
  return 'authenticated request failed (exit ' + code + (category ? ', ' + category : '') + ')'
}

export function hostedOrigin(origin: string | undefined) {
  assert(
    origin &&
      /^https:\/\/[a-z0-9.-]+$/.test(origin) &&
      new URL(origin).origin === origin &&
      !/(?:[./])npmjs\.(?:org|com)$/.test(origin) &&
      !origin.endsWith('.'),
    'Set FLAREHOUSE_BENCH_ORIGIN to your HTTPS registry origin without a path or trailing slash',
  )
  return origin
}

export function hostedSite(value: string | undefined, token: string | undefined) {
  const origin = hostedOrigin(value)
  assert(
    token && /^flr_[0-9a-f]{32}_[A-Za-z0-9_-]{43}$/.test(token),
    'Set FLAREHOUSE_BENCH_TOKEN to a temporary Flarehouse read token',
  )
  return { key: 'flarehouse', base: origin + '/npm/', token, origin }
}

type Permission = { format: string; pattern: string; actions: string[] }
export function checkGrants(
  identity: { owner: boolean; grants: Permission[] },
  inputs: Pick<Input, 'name'>[],
) {
  assert(
    identity.owner === false &&
      identity.grants.length === inputs.length &&
      inputs.every(({ name }) =>
        identity.grants.some(
          (g) =>
            g.pattern === name && g.format === 'npm' && g.actions.length === 1 && g.actions[0] === 'read',
        ),
      ),
    'Use exactly one read-only npm grant per fixture',
  )
}

type LockInput = Pick<Input, 'name' | 'version' | 'path' | 'integrity'>
export function verifySources(
  client: Client,
  site: Site,
  inputs: LockInput[],
  packages: Record<string, unknown>,
) {
  const keys = Object.keys(packages).filter((key) => key !== '')
  assert(keys.length === inputs.length, 'Unexpected dependency graph')
  for (const { name, version, path, integrity } of inputs) {
    const override = site.publicScope
    const base = override && name.startsWith(override.prefix + '/') ? override.base : site.base
    const source = base + path
    if (client === 'npm') {
      const info = packages['node_modules/' + name] as
        | { version?: string; resolved?: string; integrity?: string }
        | undefined
      assert(
        info?.version === version && info.integrity === integrity && info.resolved === source,
        'npm lockfile version, source or integrity mismatch for ' + name,
      )
    } else {
      const row = packages[name]
      // The public npm registry is represented by an empty origin in Bun text lockfiles.
      const implicit = base === 'https://registry.npmjs.org/' && (!site.token || base !== site.base)
      assert(
        Array.isArray(row) &&
          row[0] === name + '@' + version &&
          row[3] === integrity &&
          (row[1] === source || (implicit && row[1] === '')),
        'Bun lockfile version, source or integrity mismatch for ' + name,
      )
    }
  }
}
