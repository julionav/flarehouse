import { ReleaseChange } from '../../src/release'
import { Effect, Option, Redacted, Schema } from 'effect'
import * as Command from 'effect/ui/Command'
import {
  CreatedTokenSchema,
  CreateTokenInputSchema,
  RequestErrorSchema,
  SecretStringSchema,
  SessionInfoSchema,
  ThemeModeSchema,
} from '../domain/schemas.ts'
import { FlarehouseApi } from './api.ts'
import { Clipboard } from './clipboard.ts'
import { GetSession, PackagesTag, SessionTag, TokensTag } from './queries.ts'
import { ThemeStore } from './theme.ts'

export class SignIn extends Command.Service<SignIn>()('flarehouse/SignIn', {
  args: { token: SecretStringSchema },
  success: SessionInfoSchema,
  error: RequestErrorSchema,
  writes: (session) => [GetSession.set({}, Option.some(session))],
  invalidates: () => [SessionTag, PackagesTag, TokensTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* FlarehouseApi
      return ({ token }) => api.signIn(token)
    }),
  )
}

export class SignOut extends Command.Service<SignOut>()('flarehouse/SignOut', {
  success: Schema.Void,
  error: RequestErrorSchema,
  writes: () => [GetSession.set({}, Option.none())],
  invalidates: () => [SessionTag, PackagesTag, TokensTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* FlarehouseApi
      return () => api.signOut
    }),
  )
}

export class CreateToken extends Command.Service<CreateToken>()('flarehouse/CreateToken', {
  args: CreateTokenInputSchema,
  success: CreatedTokenSchema,
  error: RequestErrorSchema,
  invalidates: () => [TokensTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* FlarehouseApi
      return (input) => api.createToken(input)
    }),
  )
}

export class EditRelease extends Command.Service<EditRelease>()('flarehouse/EditRelease', {
  args: ReleaseChange,
  success: Schema.Void,
  error: RequestErrorSchema,
  invalidates: () => [PackagesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* FlarehouseApi
      return (input) => api.editRelease(input)
    }),
  )
}

export class RevokeToken extends Command.Service<RevokeToken>()('flarehouse/RevokeToken', {
  args: { id: Schema.String },
  success: Schema.Void,
  error: RequestErrorSchema,
  invalidates: () => [TokensTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* FlarehouseApi
      return ({ id }) => api.revokeToken(id)
    }),
  )
}

export class CopyText extends Command.Service<CopyText>()('flarehouse/CopyText', {
  args: { text: Schema.String },
  success: Schema.Boolean,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const clipboard = yield* Clipboard
      return ({ text }) => clipboard.writeText(text)
    }),
  )
}

export class CopySecret extends Command.Service<CopySecret>()('flarehouse/CopySecret', {
  args: { secret: SecretStringSchema },
  success: Schema.Boolean,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const clipboard = yield* Clipboard
      return ({ secret }) => clipboard.writeText(Redacted.value(secret))
    }),
  )
}

export class RefreshPackages extends Command.Service<RefreshPackages>()('flarehouse/RefreshPackages', {
  invalidates: () => [PackagesTag],
}) {
  static readonly layer = this.toLayer(() => Effect.void)
}

export class RefreshTokens extends Command.Service<RefreshTokens>()('flarehouse/RefreshTokens', {
  invalidates: () => [TokensTag],
}) {
  static readonly layer = this.toLayer(() => Effect.void)
}

export class RefreshSession extends Command.Service<RefreshSession>()('flarehouse/RefreshSession', {
  invalidates: () => [SessionTag],
}) {
  static readonly layer = this.toLayer(() => Effect.void)
}

export class LoadTheme extends Command.Service<LoadTheme>()('flarehouse/LoadTheme', {
  success: ThemeModeSchema,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const theme = yield* ThemeStore
      return () => theme.load
    }),
  )
}

export class SaveTheme extends Command.Service<SaveTheme>()('flarehouse/SaveTheme', {
  args: { mode: ThemeModeSchema },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const theme = yield* ThemeStore
      return ({ mode }) => theme.save(mode)
    }),
  )
}
