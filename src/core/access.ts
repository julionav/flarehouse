import { grantMatches } from '../permissions'
import { createHash, timingSafeEqual } from 'node:crypto'
import { Option, Schema } from 'effect'
import {
  actions,
  formats,
  HttpError,
  type Action,
  type Format,
  type Grant,
  type TokenInfo,
} from '../contract'
import { mapBounded, readDocument, type Store } from '../storage/store'
import { packageName } from './http'

export type Identity = { id: string; owner: boolean; grants: Grant[] }
export const owner: Identity = {
  id: 'owner',
  owner: true,
  grants: [{ format: '*', pattern: '*', actions: [...actions] }],
}
const encoder = new TextEncoder()
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const tokenSchema = Schema.Struct({
  name: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  expiresAt: Schema.NullOr(Schema.String),
  grants: Schema.NonEmptyArray(
    Schema.Struct({
      format: Schema.Literals([...formats, '*']),
      pattern: Schema.String,
      actions: Schema.NonEmptyArray(Schema.Literals(actions)).check(Schema.isMaxLength(actions.length)),
    }),
  ).check(Schema.isMaxLength(64)),
})
const parse = Schema.decodeUnknownOption(tokenSchema, { onExcessProperty: 'error' })
type StoredToken = { info: TokenInfo; verifier: string }
// Never keep bearer secrets, sessions or account names here. A matching digest
// still requires an authoritative version read on every request, with no TTL.
type CheckedToken = { version: string; verifier: string; grants: Grant[]; expiresAt: string | null }
const revisions = new WeakMap<object, Map<string, CheckedToken>>()
const idPattern = /^[a-f0-9]{32}$/

function checkExpiry(expiresAt: string | null) {
  if (expiresAt !== null && !(Date.parse(expiresAt) > Date.now())) unauthorized()
}

function remember(memo: Map<string, CheckedToken>, version: string, { info, verifier }: StoredToken) {
  const { id, grants, expiresAt } = info
  if (JSON.stringify(grants).length > 4096) return
  for (const grant of grants) {
    Object.freeze(grant.actions)
    Object.freeze(grant)
  }
  Object.freeze(grants)
  if (memo.size >= 128) memo.delete(memo.keys().next().value!)
  memo.set(id, { version, verifier, grants, expiresAt })
}

export function grants(identity: Identity, action: Action, format: Format, name: string) {
  return identity.owner || identity.grants.some((g) => grantMatches(g, format, name, action))
}

export function validateToken(input: unknown) {
  const parsed = parse(input)
  if (Option.isNone(parsed)) throw new HttpError(400, 'Invalid token name, grants or expiry')
  const { name, expiresAt, grants: permissions } = parsed.value
  if (/\p{Cc}/u.test(name)) throw new HttpError(400, 'Invalid name')
  if (expiresAt !== null && !(Date.parse(expiresAt) > Date.now()))
    throw new HttpError(400, 'Expiry must be in the future')
  const valid: Grant[] = permissions.map(({ format, pattern, actions: allowed }) => {
    if (pattern !== '*') packageName(pattern.endsWith('/*') ? pattern.slice(0, -2) : pattern)
    return { format, pattern, actions: [...new Set(allowed)] }
  })
  return { name, expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(), grants: valid }
}

export function randomSecret() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('/', '_')
    .replaceAll('+', '-')
    .replaceAll('=', '')
}

function equalHashes(a: string, b: string) {
  return a.length === 64 && b.length === 64 && timingSafeEqual(encoder.encode(a), encoder.encode(b))
}

export function unauthorized(): never {
  throw new HttpError(401, 'Valid registry credentials required', {
    'www-authenticate': 'Bearer realm="Flarehouse"',
  })
}

const sessionAge = 8 * 60 * 60
type Session = { id: string; until: number; binding: string }

export class Access {
  constructor(
    private readonly store: Store,
    private readonly ownerKey: string,
  ) {
    if (typeof ownerKey !== 'string' || !/^[!-~]{32,512}$/.test(ownerKey)) {
      throw new HttpError(503, 'Configure a strong FLAREHOUSE_OWNER_TOKEN before using Flarehouse')
    }
  }
  async create(input: unknown) {
    const info: TokenInfo = {
      ...validateToken(input),
      id: crypto.randomUUID().replaceAll('-', ''),
      createdAt: new Date().toISOString(),
    }
    const token = 'flr_' + info.id + '_' + randomSecret()
    const record: StoredToken = { info, verifier: hash(token) }
    if (!(await this.store.put('tokens/' + info.id, JSON.stringify(record), null)))
      throw new HttpError(409, 'Retry token creation')
    return { token, info }
  }
  async revoke(id: string) {
    if (!idPattern.test(id)) throw new HttpError(400, 'Invalid token ID')
    await this.store.delete('tokens/' + id)
  }
  async list() {
    const results = await mapBounded(
      await this.store.keys('tokens/'),
      async (key) => (await readDocument<StoredToken>(this.store, key))?.value.info,
    )
    return results
      .filter((info): info is TokenInfo => !!info)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }
  private async lookup(id: string) {
    if (!idPattern.test(id)) unauthorized()
    const row = await this.store.get('tokens/' + id)
    if (!row) unauthorized()
    const record = (await row.body.json()) as StoredToken
    if (record.info.id !== id) unauthorized()
    checkExpiry(record.info.expiresAt)
    return { ...record, version: row.version }
  }
  private async verified(id: string, verifier: string): Promise<Identity> {
    const { cacheScope } = this.store
    let memo: Map<string, CheckedToken> | undefined
    if (cacheScope && this.store.currentVersion) {
      memo = revisions.get(cacheScope)
      if (!memo) {
        memo = new Map()
        revisions.set(cacheScope, memo)
      }
      const known = memo.get(id)
      if (known && equalHashes(known.verifier, verifier)) {
        const live = await this.store.currentVersion('tokens/' + id)
        if (!live) {
          memo.delete(id)
          unauthorized()
        }
        if (live === known.version) {
          checkExpiry(known.expiresAt)
          return { id, owner: false, grants: known.grants }
        }
        memo.delete(id)
      }
    }
    const record = await this.lookup(id)
    if (!equalHashes(record.verifier, verifier)) unauthorized()
    if (memo && record.version) remember(memo, record.version, record)
    return { id, owner: false, grants: record.info.grants }
  }
  async identify(key: string, allowOwner = true): Promise<Identity> {
    if (!key || key.length > 512) unauthorized()
    const verifier = hash(key)
    if (allowOwner && equalHashes(hash(this.ownerKey), verifier)) return owner
    const match = /^flr_([a-f0-9]{32})_[a-zA-Z0-9_-]{43}$/.exec(key)
    if (!match) unauthorized()
    return this.verified(match[1], verifier)
  }
  // The opaque session never contains an API token. Owner rotation invalidates all sessions.
  async login(key: string) {
    const identity = await this.identify(key)
    const sid = randomSecret()
    const record: Session = {
      id: identity.id,
      until: Date.now() + 1000 * sessionAge,
      binding: hash('session:' + this.ownerKey),
    }
    if (!(await this.store.put('sessions/' + hash(sid), JSON.stringify(record), null)))
      throw new HttpError(409, 'Retry sign in')
    return { identity, sid }
  }
  async session(sid: string): Promise<Identity> {
    if (!/^[a-zA-Z0-9_-]{43}$/.test(sid)) unauthorized()
    const key = 'sessions/' + hash(sid)
    const record = (await readDocument<Session>(this.store, key))?.value
    if (
      !record ||
      record.until <= Date.now() ||
      !equalHashes(record.binding, hash('session:' + this.ownerKey))
    ) {
      if (record) await this.store.delete(key)
      unauthorized()
    }
    if (record.id === 'owner') return owner
    const { info } = await this.lookup(record.id)
    return { id: info.id, owner: false, grants: info.grants }
  }
  async logout(sid: string) {
    if (/^[a-zA-Z0-9_-]{43}$/.test(sid)) await this.store.delete('sessions/' + hash(sid))
  }
}

export function credentials(request: Request, format?: Format) {
  const auth = request.headers.get('authorization') ?? ''
  if (format === 'nuget' && request.headers.has('x-nuget-apikey'))
    return request.headers.get('x-nuget-apikey') ?? ''
  if (/^Bearer /i.test(auth)) return auth.slice(7)
  if (/^Basic /i.test(auth) && auth.length < 1024 && format) {
    try {
      const decoded = atob(auth.slice(6))
      if (decoded.includes(':')) return decoded.slice(decoded.indexOf(':') + 1)
    } catch {
      unauthorized()
    }
  }
  if (format === 'cargo' && !auth.includes(' ')) return auth
  return ''
}
