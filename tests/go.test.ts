import { zipSync, strToU8 } from 'fflate'
import { describe, expect, it } from 'vitest'
import { handle } from '../src/protocols/go'
import { testRegistry } from './harness'

const name = 'example.invalid/Port'
const prefix = '/example.invalid/!port/'
const v = prefix + '@v/'
const mod = 'module ' + name + '\n'
const info = (Version: string) => JSON.stringify({ Version, Time: '2026-05-05T00:00:00Z' })
const archive = (
  version: string,
  files: Record<string, string> = { 'go.mod': mod, 'hello.go': 'package hello' },
) =>
  new Uint8Array(
    zipSync(
      Object.fromEntries(
        Object.entries(files).map(([file, contents]) => [
          name + '@' + version + '/' + file,
          strToU8(contents),
        ]),
      ),
    ),
  )
const put = (body: BodyInit) => ({ method: 'PUT', body })
describe('Go module publication', () => {
  it('serves complete versions only, enforces canonical casing, and separates prereleases from latest', async () => {
    const call = testRegistry('go', handle)
    for (const version of ['v1.2.0', 'v1.1.0', 'v1.3.0-beta.1', 'v1.3.0-20260102000000-abcde1234567']) {
      expect((await call(v + version + '.info', put(info(version)))).status).toBe(201)
      expect((await call(v + version + '.info')).status).toBe(404)
      expect((await call(v + version + '.zip', put(archive(version)))).status).toBe(201)
      expect(await (await call(v + version + '.mod')).text()).toBe(mod)
    }
    expect(await (await call(v + 'list')).text()).toBe('v1.3.0-beta.1\nv1.2.0\nv1.1.0\n')
    expect(await (await call(prefix + '@latest')).text()).toBe(info('v1.2.0'))
    expect((await call('/example.invalid/Port/@v/list')).status).toBe(400)
    expect((await call('/example.invalid%2f!port/@v/list')).status).toBe(400)
  })
  it('validates coordinates, module identity, versions, and an embedded go.mod against the stored file', async () => {
    const call = testRegistry('go', handle)
    const base = v + 'v1.0.0'
    for (const value of ['v2.0.0', 'v01.2.3', 'v1.2.3+bad', '1.0.0', 'v1.2']) {
      expect((await call(v + value + '.info', put(info(value)))).status).toBe(400)
    }
    expect((await call(base + '.info', put(info('v1.0.1')))).status).toBe(400)
    expect((await call(base + '.mod', put('module example.invalid/other'))).status).toBe(400)
    expect((await call(base + '.mod', put(mod))).status).toBe(201)
    expect((await call(base + '.zip', put(archive('v1.0.0', { 'go.mod': mod + 'go 1.19\n' })))).status).toBe(
      409,
    )
    expect((await call('/example.invalid/!port/v2/@v/v2.0.0.info', put(info('v2.0.0')))).status).toBe(201)
  })
  it('rejects inconsistent ZIP names, unsafe paths, wrong prefixes and malformed bytes', async () => {
    const call = testRegistry('go', handle)
    const corrupt = archive('v1.0.0')
    corrupt[30] = 0x65 === corrupt[30] ? 0x66 : 0x65
    for (const body of [
      corrupt,
      new Uint8Array([80, 75, 0]),
      archive('v1.0.1'),
      ...['../bad', '/abs', 'dir/go.mod', 'vendor/test', 'dir\\file', 'a:b'].map((path) =>
        archive('v1.0.0', { [path]: 'abc' }),
      ),
    ]) {
      expect((await call(v + 'v1.0.0.zip', put(body))).status).toBe(400)
    }
  })
})
