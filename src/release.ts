import { Schema } from 'effect'
import { formats } from './contract'

export const ReleaseChange = Schema.Struct({
  format: Schema.Literals(formats),
  name: Schema.String,
  version: Schema.String,
  action: Schema.Literals(['tag', 'untag', 'yank', 'restore']),
  tag: Schema.optionalKey(Schema.String),
  // A tag edit must carry the last target observed by the user. null means new.
  previous: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
export type ReleaseChange = typeof ReleaseChange.Type
