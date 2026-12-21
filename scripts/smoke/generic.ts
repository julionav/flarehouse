import assert from 'node:assert/strict'
import { smokeEnv } from './env'
const { origin, auth } = smokeEnv()
const url = origin + '/generic/fixture-' + crypto.randomUUID() + '/1.0.0/readme.txt'
const content = 'Flarehouse storage test\n'
const upload = await fetch(url, { method: 'PUT', headers: auth, body: content, redirect: 'error' })
assert.equal(upload.status, 201)
const received = await fetch(url, { headers: auth, redirect: 'error' })
assert.equal(received.status, 200)
assert.equal(await received.text(), content)
assert.equal(
  received.headers.get('x-checksum-sha256'),
  new Bun.CryptoHasher('sha256').update(content).digest('hex'),
)
assert.equal((await fetch(url)).status, 401)
assert.equal((await fetch(url, { method: 'PUT', headers: auth, body: 'other' })).status, 409)
const range = await fetch(url, { headers: { ...auth, Range: 'bytes=0-' + ('Flarehouse'.length - 1) } })
assert.equal(range.status, 206)
assert.equal(await range.text(), 'Flarehouse')
console.log('Generic upload, digest, byte-range, anonymous denial and immutability passed')
