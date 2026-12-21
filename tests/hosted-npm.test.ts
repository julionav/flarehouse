import { describe, expect, it } from 'vitest'
import { checkGrants, clientFailure, hostedSite, verifySources } from '../scripts/bench/npm-checks'

const secret = 'flr_' + '0'.repeat(32) + '_' + 'a'.repeat(43)
const hosted = hostedSite('https://registry.example', secret)
const publicSite = { key: 'npmjs', base: 'https://registry.npmjs.org/' }
const input = {
  name: 'sample',
  version: '1.0.0',
  integrity: 'sha512-test',
  path: 'sample/-/sample-1.0.0.tgz',
}
const grant = { format: 'npm', pattern: 'sample', actions: ['read'] }

describe('hosted comparison guardrails', () => {
  it('keeps only known npm error codes from authenticated client output', () => {
    const failure = clientFailure('npm error code E403\nGET ' + hosted.base + ' test ' + secret, 1)
    expect(failure).toBe('authenticated request failed (exit 1, E403)')
    expect(clientFailure('unrecognized: ' + secret, 1)).toBe('authenticated request failed (exit 1)')
  })
  it('only accepts a canonical private HTTPS origin and a scoped credential', () => {
    expect(hosted.base).toBe('https://registry.example/npm/')
    for (const origin of [
      undefined,
      'http://registry.example',
      'https://registry.npmjs.org',
      'https://registry.npmjs.org.',
      'https://npmjs.com',
      'https://foo.npmjs.com',
      'https://example.org@registry.example',
      'https://registry.example#fragment',
      'https://registry.example/',
      'https://registry.example/npm/',
      'https://registry.example\nregistry=other',
      'https://registry.example?token=test',
      'https://registry.example:443',
    ]) {
      expect(() => hostedSite(origin, secret)).toThrow()
    }
    for (const key of [undefined, 'owner', secret + '\n', 'x'.repeat(64)])
      expect(() => hostedSite(hosted.origin, key)).toThrow()
  })
  it('rejects owner and broader grants even when the packages can be read', () => {
    checkGrants({ owner: false, grants: [grant] }, [input])
    expect(() => checkGrants({ owner: true, grants: [grant] }, [input])).toThrow()
    for (const grants of [
      [],
      [grant, grant],
      [{ ...grant, format: '*' }],
      [{ ...grant, pattern: '*' }],
      [{ ...grant, actions: ['read', 'publish'] }],
      [{ ...grant, pattern: 'other' }],
    ]) {
      expect(() => checkGrants({ owner: false, grants }, [input])).toThrow()
    }
  })
  it('checks each npm lockfile entry against its origin, version and digest', () => {
    const row = { version: input.version, integrity: input.integrity, resolved: hosted.base + input.path }
    const validate = (entry: unknown) =>
      verifySources('npm', hosted, [input], { '': {}, 'node_modules/sample': entry })
    validate(row)
    for (const bad of [
      { ...row, resolved: publicSite.base + input.path },
      { ...row, version: '2.0.0' },
      { ...row, integrity: 'unexpected' },
    ]) {
      expect(() => validate(bad)).toThrow()
    }
    expect(() =>
      verifySources('npm', hosted, [input], { 'node_modules/sample': row, 'node_modules/other': {} }),
    ).toThrow()
  })
  it('checks scoped mixed registries separately and rejects fallback in either direction', () => {
    const site = { ...hosted, publicScope: { prefix: '@public', base: publicSite.base } }
    const scoped = { ...input, name: '@public/sample', path: '@public/' + input.path }
    const adjacent = { ...input, name: '@public-other/sample', path: '@public-other/' + input.path }
    const entries = (publicBase: string, privateBase: string) => ({
      'node_modules/@public/sample': { ...scoped, resolved: publicBase + scoped.path },
      'node_modules/@public-other/sample': { ...adjacent, resolved: privateBase + adjacent.path },
    })
    const check = (first: string, second: string) =>
      verifySources('npm', site, [scoped, adjacent], entries(first, second))
    check(publicSite.base, hosted.base)
    expect(() => check(hosted.base, hosted.base)).toThrow()
    expect(() => check(publicSite.base, publicSite.base)).toThrow()
    const bun = (first: string, second: string) =>
      verifySources('bun', site, [scoped, adjacent], {
        [scoped.name]: [scoped.name + '@' + scoped.version, first, {}, scoped.integrity],
        [adjacent.name]: [adjacent.name + '@' + adjacent.version, second, {}, adjacent.integrity],
      })
    bun('', hosted.base + adjacent.path)
    bun(publicSite.base + scoped.path, hosted.base + adjacent.path)
    expect(() => bun('', '')).toThrow()
    expect(() => bun(hosted.base + scoped.path, hosted.base + adjacent.path)).toThrow()
  })
  it('accepts an implicit public Bun source only for the public participant', () => {
    const row = (source: string) => ({ sample: ['sample@1.0.0', source, {}, input.integrity] })
    verifySources('bun', publicSite, [input], row(''))
    verifySources('bun', hosted, [input], row(hosted.base + input.path))
    expect(() => verifySources('bun', hosted, [input], row(''))).toThrow()
    expect(() => verifySources('bun', hosted, [input], row(publicSite.base + input.path))).toThrow()
    expect(() => verifySources('bun', publicSite, [input], row(hosted.base + input.path))).toThrow()
  })
})
