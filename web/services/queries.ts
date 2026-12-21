import { Effect, Schema } from 'effect'
import * as Query from 'effect/ui/Query'
import {
  ApiError,
  FormatSchema,
  PackageInfoSchema,
  RequestErrorSchema,
  SessionInfoSchema,
  TokenInfoSchema,
} from '../domain/schemas.ts'
import { FlarehouseApi } from './api.ts'

export const SessionTag = Query.Tag('flarehouse/Session')
export const PackagesTag = Query.Tag('flarehouse/Packages')
export const TokensTag = Query.Tag('flarehouse/Tokens')

export class GetSession extends Query.Service<GetSession>()('flarehouse/GetSession', {
  success: Schema.Option(SessionInfoSchema),
  error: ApiError,
  staleTime: '30 seconds',
  tags: [SessionTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* FlarehouseApi
      return () => api.getSession
    }),
  )
}

export class ListPackages extends Query.Service<ListPackages>()('flarehouse/ListPackages', {
  // A prior owner's cached results must not appear while a new token's query loads.
  args: { actor: Schema.String },
  success: Schema.Array(PackageInfoSchema),
  error: RequestErrorSchema,
  staleTime: '15 seconds',
  tags: [PackagesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* FlarehouseApi
      return () => api.listPackages
    }),
  )
}

export class GetPackage extends Query.Service<GetPackage>()('flarehouse/GetPackage', {
  args: {
    actor: Schema.String,
    format: FormatSchema,
    name: Schema.String,
  },
  success: PackageInfoSchema,
  error: RequestErrorSchema,
  staleTime: '15 seconds',
  tags: [PackagesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* FlarehouseApi
      return ({ format, name }) => api.getPackage(format, name)
    }),
  )
}

export class ListTokens extends Query.Service<ListTokens>()('flarehouse/ListTokens', {
  success: Schema.Array(TokenInfoSchema),
  error: RequestErrorSchema,
  staleTime: '15 seconds',
  tags: [TokensTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* FlarehouseApi
      return () => api.listTokens
    }),
  )
}
