import { Effect, Schema } from 'effect'
import * as Route from 'effect/ui/Route'
import { FormatFilterSchema, FormatSchema, PackageSortSchema } from './domain/schemas.ts'

export const AppRoute = Route.union({
  Packages: Route.make('/', {
    search: {
      q: Schema.optional(Schema.String),
      format: FormatFilterSchema.pipe(Schema.withDecodingDefaultKey(Effect.succeed('all' as const))),
      sort: PackageSortSchema.pipe(Schema.withDecodingDefaultKey(Effect.succeed('updated' as const))),
    },
  }),
  Package: Route.make('/package', {
    search: {
      format: FormatSchema,
      name: Schema.String,
      version: Schema.optional(Schema.String),
    },
  }),
  Tokens: Route.make('/tokens'),
  NotFound: Route.make('/*'),
})

export type AppRoute = typeof AppRoute.Type
