import { Schema } from 'effect'
import { actions, formats } from '../../src/contract.ts'

export const FormatSchema = Schema.Literals(formats)
export type Format = typeof FormatSchema.Type

export const GrantFormatSchema = Schema.Literals(['*', ...formats])
export type GrantFormat = typeof GrantFormatSchema.Type

export const ActionSchema = Schema.Literals(actions)
export type Action = typeof ActionSchema.Type

export const GrantSchema = Schema.Struct({
  format: GrantFormatSchema,
  pattern: Schema.String,
  actions: Schema.Array(ActionSchema),
})
export type Grant = typeof GrantSchema.Type

export const TokenInfoSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  grants: Schema.Array(GrantSchema),
  createdAt: Schema.String,
  expiresAt: Schema.NullOr(Schema.String),
})
export type TokenInfo = typeof TokenInfoSchema.Type

export const FileInfoSchema = Schema.Struct({
  name: Schema.String,
  size: Schema.Number,
  sha256: Schema.String,
  contentType: Schema.String,
})
export type FileInfo = typeof FileInfoSchema.Type

export const ReleaseSchema = Schema.Struct({
  version: Schema.String,
  createdAt: Schema.String,
  publisher: Schema.String,
  metadata: Schema.Record(Schema.String, Schema.Unknown),
  files: Schema.Array(FileInfoSchema),
  yanked: Schema.optional(Schema.Boolean),
})
export type Release = typeof ReleaseSchema.Type

export const PackageInfoSchema = Schema.Struct({
  format: FormatSchema,
  name: Schema.String,
  updatedAt: Schema.String,
  tags: Schema.Record(Schema.String, Schema.String),
  releases: Schema.Array(ReleaseSchema),
})
export type PackageInfo = typeof PackageInfoSchema.Type

export const SessionInfoSchema = Schema.Struct({
  id: Schema.String,
  owner: Schema.Boolean,
  grants: Schema.Array(GrantSchema),
})
export type SessionInfo = typeof SessionInfoSchema.Type

export const PackagesResponseSchema = Schema.Struct({
  packages: Schema.Array(PackageInfoSchema),
  cursor: Schema.optional(Schema.String),
})
export type PackagesPage = typeof PackagesResponseSchema.Type

export const TokensResponseSchema = Schema.Struct({
  tokens: Schema.Array(TokenInfoSchema),
})

export const CreateTokenInputSchema = Schema.Struct({
  name: Schema.String,
  grants: Schema.Array(GrantSchema),
  expiresAt: Schema.NullOr(Schema.String),
})
export type CreateTokenInput = typeof CreateTokenInputSchema.Type

export const CreatedTokenSchema = Schema.Struct({
  token: Schema.Redacted(Schema.String),
  info: TokenInfoSchema,
})
export type CreatedToken = typeof CreatedTokenSchema.Type

export const ErrorPayloadSchema = Schema.Struct({
  error: Schema.String,
})

export const SecretStringSchema = Schema.Redacted(Schema.String)

export const PackageSortSchema = Schema.Literals(['updated', 'name', 'releases'])
export type PackageSort = typeof PackageSortSchema.Type

export const FormatFilterSchema = Schema.Literals(['all', ...formats])
export type FormatFilter = typeof FormatFilterSchema.Type

export const ThemeModeSchema = Schema.Literals(['system', 'light', 'dark'])
export type ThemeMode = typeof ThemeModeSchema.Type

export class ApiError extends Schema.TaggedError<ApiError>()('ApiError', {
  status: Schema.Number,
  message: Schema.String,
}) {}

export class UnauthorizedError extends Schema.TaggedError<UnauthorizedError>()('UnauthorizedError', {
  message: Schema.String,
}) {}

export class ForbiddenError extends Schema.TaggedError<ForbiddenError>()('ForbiddenError', {
  message: Schema.String,
}) {}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()('NotFoundError', {
  message: Schema.String,
}) {}

export const RequestErrorSchema = Schema.Union([ApiError, UnauthorizedError, ForbiddenError, NotFoundError])
export type RequestError = typeof RequestErrorSchema.Type
