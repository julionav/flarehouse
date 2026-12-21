import { describe, expect, it } from 'vitest'
import { fixture } from '../scripts/bench/fixtures'
import type { Adapter } from '../src/contract'
import { owner } from '../src/core/access'
import { blockSize } from '../src/core/limits'
import { handle as nuget } from '../src/protocols/nuget'
import { handle as pypi } from '../src/protocols/pypi'
import { handle as cargo } from '../src/protocols/cargo'
import { handle as npm } from '../src/protocols/npm'
import { handle as maven } from '../src/protocols/maven'
import { handle as go } from '../src/protocols/go'
import { memoryStore } from '../src/storage/memory'
import { testRegistry } from './harness'

const boundary = '--AbC-47_uy'
const marker = '--' + boundary
const field = (key: string, value: string) =>
  marker + '\r\nContent-Disposition: form-data; name="' + key + '"\r\n\r\n' + value + '\r\n'
const file = (name: string, bytes: Uint8Array, format: 'nuget' | 'pypi') =>
  Buffer.concat([
    Buffer.from(
      marker +
        '\r\nContent-Disposition: form-data; ' +
        (format === 'pypi' ? 'name="content"; ' : '') +
        'filename="' +
        name +
        '"\r\nContent-Type: application/octet-stream\r\n\r\n',
    ),
    bytes,
    Buffer.from('\r\n'),
  ])
const finish = Buffer.from(marker + '--\r\n')
function form(bytes: Buffer, width = 1, method = 'POST'): RequestInit {
  let pos = 0
  return {
    method,
    headers: { 'content-type': 'multipart/form-data; boundary="' + boundary + '"' },
    duplex: 'half',
    body: new ReadableStream({
      pull(controller) {
        if (pos >= bytes.length) return controller.close()
        controller.enqueue(bytes.subarray(pos, pos + width))
        pos += width
      },
    }),
  } as RequestInit
}

describe('streamed forms and archive limits', () => {
  it('accepts unnamed NuGet files and preserves boundary lookalikes in binary data', async () => {
    const zip = await fixture(
      'nuget',
      'test',
      new TextEncoder().encode('a\r\n' + marker + 'x\n' + marker + '\0'),
    )
    const call = testRegistry('nuget', nuget)
    const body = Buffer.concat([file('package.nupkg', zip.artifact, 'nuget'), finish])
    expect((await call('/api/v2/package', form(body, 1, 'PUT'))).status).toBe(201)
    const r = await call(zip.download.slice('/nuget'.length))
    expect(Buffer.compare(Buffer.from(await r.arrayBuffer()), zip.artifact)).toBe(0)
  })
  it('accepts a wheel before its identity, and rejects ambiguous identity, extra files or broken trailers', async () => {
    const zip = await fixture('pypi', 'test', new Uint8Array(76))
    const part = file('flarehousetest-1.0.0-py3-none-any.whl', zip.artifact, 'pypi')
    const fields = Buffer.from(
      field(':action', 'file_upload') +
        field('name', 'flarehousetest') +
        field('version', '1.0.0') +
        field('summary', 'Paquete ágil 🔥'),
    )
    const store = memoryStore()
    const call = testRegistry('pypi', pypi, owner, store)
    for (const data of [
      [part, fields, part, finish],
      [part, fields, Buffer.from(field('version', '2.0.0')), finish],
      [part, fields, finish.subarray(0, finish.length - 3)],
      [part, fields, finish, Buffer.from('extra')],
    ]) {
      expect((await call('/legacy/', form(Buffer.concat(data), 7))).status).toBe(400)
      expect(await store.keys('')).toEqual([])
    }
    expect((await call('/legacy/', form(Buffer.concat([part, fields, finish])))).status).toBe(200)
    const r = await call(zip.download.slice('/pypi'.length))
    expect(Buffer.compare(Buffer.from(await r.arrayBuffer()), zip.artifact)).toBe(0)
  })
  it('never writes an immutable blob for an unauthorized late identity and disposes scratch data', async () => {
    const store = memoryStore()
    const restricted = testRegistry(
      'pypi',
      pypi,
      { owner: false, id: 'limited', grants: [{ format: 'pypi', actions: ['publish'], pattern: 'allowed' }] },
      store,
    )
    const bytes = file('other-1.0.0-py3-none-any.whl', new Uint8Array(blockSize + 1), 'pypi')
    const fields = Buffer.from(
      field(':action', 'file_upload') + field('name', 'other') + field('version', '1.0.0'),
    )
    expect((await restricted('/legacy/', form(Buffer.concat([bytes, fields, finish]), 65000))).status).toBe(
      403,
    )
    expect(await store.keys('')).toEqual([])
  })
  it('caps metadata independently of artifact bytes', async () => {
    const bytes = Buffer.from(field('name', 'X'.repeat(1024 * 1024)) + marker + '--')
    const call = testRegistry('pypi', pypi)
    expect((await call('/legacy/', form(bytes, 16000))).status).toBe(413)
  })
  const adapters = { npm, cargo, pypi, nuget, maven, go }
  for (const [format, adapter] of Object.entries(adapters) as [keyof typeof adapters, Adapter][]) {
    it('enforces the configured expansion cap for ' + format, async () => {
      const pkg = await fixture(format, 'cap', new Uint8Array(8192))
      const mount = '/' + format
      const upload = pkg.uploads.find((u) => format !== 'go' || u.path.endsWith('.zip'))!
      const store = memoryStore()
      const call = testRegistry(format, adapter, owner, store, undefined, 1024)
      const r = await call(upload.path.slice(mount.length), {
        method: upload.method,
        body: upload.body,
        headers: upload.contentType ? { 'content-type': upload.contentType } : {},
      })
      expect(r.status).toBe(413)
      expect(await store.keys('')).toEqual([])
    })
  }
})
