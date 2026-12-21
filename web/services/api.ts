import type { ReleaseChange } from '../../src/release'
import { Context, Effect, Layer, Option, Redacted, Schema } from 'effect'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import { canSession } from '../domain/permissions.ts'
import {
  ApiError,
  type CreatedToken,
  CreatedTokenSchema,
  type CreateTokenInput,
  ErrorPayloadSchema,
  ForbiddenError,
  type Format,
  NotFoundError,
  type PackageInfo,
  PackageInfoSchema,
  type PackagesPage,
  PackagesResponseSchema,
  type RequestError,
  type SessionInfo,
  SessionInfoSchema,
  type TokenInfo,
  TokensResponseSchema,
  UnauthorizedError,
} from '../domain/schemas.ts'

const MAX_CATALOG_PAGES = 100

const readErrorMessage = (response: HttpClientResponse.HttpClientResponse, fallback: string) =>
  HttpClientResponse.schemaBodyJson(ErrorPayloadSchema)(response).pipe(
    Effect.map((payload) => payload.error),
    Effect.catch(() => Effect.succeed(fallback)),
  )

const toTypedError = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
): Effect.fn.Return<RequestError> {
  const fallback = `Request failed (${response.status})`
  const message = yield* readErrorMessage(response, fallback)
  if (response.status === 401) return new UnauthorizedError({ message })
  if (response.status === 403) return new ForbiddenError({ message })
  if (response.status === 404) return new NotFoundError({ message })
  return new ApiError({ status: response.status, message })
})

const mapNetworkError = (error: { readonly message: string }) =>
  new ApiError({
    status: 0,
    message: error.message || 'Unable to reach the Flarehouse server',
  })

const collectAllPages = (
  fetchPage: (cursor?: string) => Effect.Effect<PackagesPage, RequestError>,
): Effect.Effect<ReadonlyArray<PackageInfo>, RequestError> =>
  Effect.gen(function* () {
    const collected = new Map<string, PackageInfo>()
    const seenCursors = new Set<string>()
    let cursor: string | undefined = undefined

    for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
      const result: PackagesPage = yield* fetchPage(cursor)
      for (const pkg of result.packages) {
        collected.set(`${pkg.format}/${pkg.name}`, pkg)
      }
      if (result.cursor === undefined || result.cursor.length === 0 || seenCursors.has(result.cursor)) {
        break
      }
      seenCursors.add(result.cursor)
      cursor = result.cursor
    }

    return Array.from(collected.values())
  })

export interface MemorySeed {
  readonly ownerToken?: string
  readonly initialSession?: SessionInfo | null
  readonly packages?: ReadonlyArray<PackageInfo>
  readonly pageSize?: number
  readonly tokens?: ReadonlyArray<{ readonly secret: string; readonly info: TokenInfo }>
}

export class FlarehouseApi extends Context.Service<
  FlarehouseApi,
  {
    readonly getSession: Effect.Effect<Option.Option<SessionInfo>, ApiError>
    readonly signIn: (token: Redacted.Redacted<string>) => Effect.Effect<SessionInfo, RequestError>
    readonly signOut: Effect.Effect<void, RequestError>
    readonly listPackagesPage: (cursor?: string, limit?: number) => Effect.Effect<PackagesPage, RequestError>
    readonly listPackages: Effect.Effect<ReadonlyArray<PackageInfo>, RequestError>
    readonly getPackage: (format: Format, name: string) => Effect.Effect<PackageInfo, RequestError>
    readonly listTokens: Effect.Effect<ReadonlyArray<TokenInfo>, RequestError>
    readonly createToken: (input: CreateTokenInput) => Effect.Effect<CreatedToken, RequestError>
    readonly editRelease: (input: ReleaseChange) => Effect.Effect<void, RequestError>
    readonly revokeToken: (id: string) => Effect.Effect<void, RequestError>
  }
>()('flarehouse/web/FlarehouseApi') {
  static readonly layerHttp = Layer.effect(
    FlarehouseApi,
    Effect.gen(function* () {
      const api = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequestInput((req) =>
          req.pipe(
            HttpClientRequest.prependUrl('/api'),
            HttpClientRequest.acceptJson,
            HttpClientRequest.setHeader('X-Flarehouse-Client', 'web'),
          ),
        ),
      )

      const executeJson = <S extends Schema.Top & { readonly DecodingServices: never }>(
        request: HttpClientRequest.HttpClientRequest,
        schema: S,
      ): Effect.Effect<S['Type'], RequestError> =>
        Effect.gen(function* () {
          const response = yield* api.execute(request).pipe(Effect.mapError(mapNetworkError))
          if (response.status < 200 || response.status >= 300) {
            return yield* yield* toTypedError(response)
          }
          return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
            Effect.mapError(
              (err) =>
                new ApiError({
                  status: response.status,
                  message: `Unexpected server response: ${err.message}`,
                }),
            ),
          )
        })

      const executeVoid = (request: HttpClientRequest.HttpClientRequest): Effect.Effect<void, RequestError> =>
        Effect.gen(function* () {
          const response = yield* api.execute(request).pipe(Effect.mapError(mapNetworkError))
          if (response.status < 200 || response.status >= 300) {
            return yield* yield* toTypedError(response)
          }
        })

      const getSession = Effect.gen(function* () {
        const response = yield* api
          .execute(HttpClientRequest.get('/session'))
          .pipe(Effect.mapError(mapNetworkError))
        if (response.status === 401) {
          return Option.none<SessionInfo>()
        }
        if (response.status < 200 || response.status >= 300) {
          const message = yield* readErrorMessage(response, `Session check failed (${response.status})`)
          return yield* new ApiError({ status: response.status, message })
        }
        const session = yield* HttpClientResponse.schemaBodyJson(SessionInfoSchema)(response).pipe(
          Effect.mapError(
            (err) =>
              new ApiError({
                status: response.status,
                message: `Invalid session response: ${err.message}`,
              }),
          ),
        )
        return Option.some(session)
      })

      const signIn = Effect.fnUntraced(function* (
        token: Redacted.Redacted<string>,
      ): Effect.fn.Return<SessionInfo, RequestError> {
        const request = HttpClientRequest.post('/session').pipe(
          HttpClientRequest.bodyJsonUnsafe({ token: Redacted.value(token) }),
        )
        const response = yield* api.execute(request).pipe(Effect.mapError(mapNetworkError))
        if (response.status < 200 || response.status >= 300) {
          return yield* yield* toTypedError(response)
        }
        const direct = yield* HttpClientResponse.schemaBodyJson(SessionInfoSchema)(response).pipe(
          Effect.option,
        )
        if (Option.isSome(direct)) {
          return direct.value
        }
        const fetched = yield* getSession
        return yield* Option.match(fetched, {
          onNone: () =>
            Effect.fail(
              new UnauthorizedError({
                message: 'Session cookie was not accepted by the browser.',
              }),
            ),
          onSome: Effect.succeed,
        })
      })

      const signOut = executeVoid(HttpClientRequest.make('DELETE')('/session'))

      const listPackagesPage = (cursor?: string, limit?: number) => {
        const urlParams: Record<string, string> = {}
        if (cursor !== undefined && cursor.length > 0) urlParams['cursor'] = cursor
        if (limit !== undefined) urlParams['limit'] = String(limit)
        return executeJson(HttpClientRequest.get('/packages', { urlParams }), PackagesResponseSchema)
      }

      const listPackages = collectAllPages((cursor) => listPackagesPage(cursor))

      const getPackage = (format: Format, name: string) =>
        executeJson(HttpClientRequest.get('/package', { urlParams: { format, name } }), PackageInfoSchema)

      const listTokens = executeJson(HttpClientRequest.get('/tokens'), TokensResponseSchema).pipe(
        Effect.map((res) => res.tokens),
      )

      const createToken = (input: CreateTokenInput) =>
        executeJson(
          HttpClientRequest.post('/tokens').pipe(HttpClientRequest.bodyJsonUnsafe(input)),
          CreatedTokenSchema,
        )

      const revokeToken = (id: string) =>
        executeVoid(HttpClientRequest.make('DELETE')(`/tokens/${encodeURIComponent(id)}`))

      return FlarehouseApi.of({
        getSession,
        signIn,
        signOut,
        listPackagesPage,
        listPackages,
        getPackage,
        listTokens,
        createToken,
        editRelease: (input) =>
          executeVoid(HttpClientRequest.put('/release').pipe(HttpClientRequest.bodyJsonUnsafe(input))),
        revokeToken,
      })
    }),
  )

  static readonly layerMemory = (seed: MemorySeed = {}) =>
    Layer.sync(FlarehouseApi, () => {
      const ownerToken = seed.ownerToken ?? 'owner-secret-token'
      let session: SessionInfo | null = seed.initialSession ?? null
      const packages = [...(seed.packages ?? [])]
      const defaultPageSize = seed.pageSize ?? 100
      const tokens: Array<{ readonly secret: string; readonly info: TokenInfo }> = [...(seed.tokens ?? [])]
      let nextTokenNumber = tokens.length + 1

      const requireSession = (): Effect.Effect<SessionInfo, UnauthorizedError> =>
        session === null
          ? Effect.fail(new UnauthorizedError({ message: 'Sign in required' }))
          : Effect.succeed(session)

      const listPackagesPage = (cursor?: string, limit?: number): Effect.Effect<PackagesPage, RequestError> =>
        Effect.gen(function* () {
          const current = yield* requireSession()
          const pageLimit = limit ?? defaultPageSize
          const readable = packages
            .filter((pkg) => canSession(current, pkg.format, pkg.name, 'read'))
            .sort((a, b) => `${a.format}/${a.name}`.localeCompare(`${b.format}/${b.name}`))
          const start =
            cursor === undefined
              ? 0
              : Math.max(0, readable.findIndex((pkg) => `${pkg.format}/${pkg.name}` === cursor) + 1)
          // Match server catalog() behavior: summary releases strip metadata
          const slice = readable.slice(start, start + pageLimit).map((pkg) => ({
            ...pkg,
            releases: pkg.releases.map((rel) => ({ ...rel, metadata: {} })),
          }))
          const hasMore = start + pageLimit < readable.length
          const last = slice.at(-1)
          return hasMore && last !== undefined
            ? { packages: slice, cursor: `${last.format}/${last.name}` }
            : { packages: slice }
        })

      return FlarehouseApi.of({
        getSession: Effect.sync(() => Option.fromNullishOr(session)),
        signIn: (secret) =>
          Effect.suspend(() => {
            const raw = Redacted.value(secret).trim()
            if (raw === ownerToken) {
              session = {
                id: 'owner',
                owner: true,
                grants: [{ format: '*', pattern: '*', actions: ['read', 'publish', 'manage'] }],
              }
              return Effect.succeed(session)
            }
            const match = tokens.find((entry) => entry.secret === raw)
            if (match !== undefined) {
              session = {
                id: match.info.id,
                owner: false,
                grants: match.info.grants,
              }
              return Effect.succeed(session)
            }
            return Effect.fail(new UnauthorizedError({ message: 'Invalid token' }))
          }),
        signOut: Effect.sync(() => {
          session = null
        }),
        listPackagesPage,
        listPackages: collectAllPages((cursor) => listPackagesPage(cursor)),
        getPackage: (format, name) =>
          Effect.gen(function* () {
            const current = yield* requireSession()
            if (!canSession(current, format, name, 'read')) {
              return yield* new ForbiddenError({ message: 'Missing read grant for this package' })
            }
            const found = packages.find((pkg) => pkg.format === format && pkg.name === name)
            if (found === undefined) {
              return yield* new NotFoundError({ message: `Package ${format}/${name} not found` })
            }
            return found
          }),
        listTokens: Effect.gen(function* () {
          const current = yield* requireSession()
          if (!current.owner) {
            return yield* new ForbiddenError({ message: 'Owner session required' })
          }
          return tokens.map((entry) => entry.info)
        }),
        createToken: (input) =>
          Effect.gen(function* () {
            const current = yield* requireSession()
            if (!current.owner) {
              return yield* new ForbiddenError({ message: 'Owner session required' })
            }
            if (input.name.trim().length === 0 || input.grants.length === 0) {
              return yield* new ApiError({ status: 400, message: 'Token name and grants required' })
            }
            const id = `tok_${nextTokenNumber}`
            const rawSecret = `flr_test_${nextTokenNumber}_secret`
            nextTokenNumber += 1
            const info: TokenInfo = {
              id,
              name: input.name.trim(),
              grants: input.grants,
              createdAt: '2026-12-21T12:00:00.000Z',
              expiresAt: input.expiresAt,
            }
            tokens.push({ secret: rawSecret, info })
            return { token: Redacted.make(rawSecret), info }
          }),
        editRelease: ({ name, format, version, action, tag, previous }) =>
          Effect.gen(function* () {
            const current = yield* requireSession()
            if (!canSession(current, format, name, 'read') || !canSession(current, format, name, 'manage'))
              return yield* new ForbiddenError({ message: 'Missing package permissions' })
            const i = packages.findIndex((pkg) => pkg.name === name && pkg.format === format)
            const pkg = packages[i]
            if (!pkg || !pkg.releases.some((r) => r.version === version))
              return yield* new NotFoundError({ message: 'Release not found' })
            const tags = { ...pkg.tags }
            if (action === 'tag' || action === 'untag') {
              if (!tag || (tags[tag] ?? null) !== previous)
                return yield* new ApiError({ status: 409, message: 'Tag changed' })
              if (action === 'untag') delete tags[tag]
              else tags[tag] = version
              packages[i] = { ...pkg, tags }
            } else
              packages[i] = {
                ...pkg,
                releases: pkg.releases.map((r) =>
                  r.version === version ? { ...r, yanked: action === 'yank' } : r,
                ),
              }
          }),
        revokeToken: (id) =>
          Effect.gen(function* () {
            const current = yield* requireSession()
            if (!current.owner) {
              return yield* new ForbiddenError({ message: 'Owner session required' })
            }
            const index = tokens.findIndex((entry) => entry.info.id === id)
            if (index === -1) {
              return yield* new NotFoundError({ message: 'Token not found' })
            }
            tokens.splice(index, 1)
          }),
      })
    })
}
