import { Schema } from 'effect'
import * as Command from 'effect/ui/Command'
import * as UiSchema from 'effect/ui/UiSchema'
import * as Html from 'effect/ui/html/Html'
import { ToastProvider } from 'effect/ui/kit/Toast'
import { ReleaseChange } from '../../src/release'
import { FormatSchema } from '../domain/schemas'
import { EditRelease } from '../services/commands'
import { TagIcon } from './icons'

const messages = UiSchema.TaggedEnum({
  Toggle: {},
  Input: { value: Schema.String },
  Review: { change: ReleaseChange },
  Cancel: {},
  Confirm: {},
  Saved: {},
  Failed: { reason: Schema.String },
  Expired: {},
})
const prompts: Record<ReleaseChange['action'], string> = {
  tag: 'Set tag',
  untag: 'Remove tag',
  yank: 'Yank release',
  restore: 'Restore release',
}
function explanation(change: ReleaseChange) {
  const { action, format, version, tag, previous } = change
  if (action === 'tag')
    return previous
      ? 'Move ' +
          tag +
          ' from ' +
          previous +
          ' to ' +
          version +
          '? Future installs using this tag will resolve to the selected version.'
      : 'Create ' + tag + ' on ' + version + '?'
  if (action === 'untag')
    return 'Remove ' + tag + ' from ' + version + '? The release and its files will remain available.'
  if (action === 'restore')
    return 'Clear the yanked status on ' + version + '? Existing tags will stay in place.'
  const effect =
    format === 'npm'
      ? 'npm will warn on install. Tags will still resolve to this release.'
      : format === 'generic'
        ? 'The registry will flag this release in its metadata.'
        : 'Package indexes will mark or omit the release according to the format.'
  return 'Yank ' + version + '? ' + effect + ' Existing files remain downloadable.'
}
export const ReleaseActions = Html.component({
  name: 'ReleaseActions',
  props: Schema.Struct({
    format: FormatSchema,
    name: Schema.String,
    version: Schema.String,
    yanked: Schema.Boolean,
    tags: Schema.Record(Schema.String, Schema.String),
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
    tag: Schema.String,
    review: Schema.NullOr(ReleaseChange),
    error: Schema.NullOr(Schema.String),
  }),
  events: UiSchema.TaggedEnum({ SessionExpired: {} }),
  message: messages,
}).make({
  init: () => ({ open: false, tag: '', review: null, error: null }),
  update: {
    Toggle: ($) => $.evolve({ open: !$.model.open, error: null, review: null }),
    Input: ($, { value }) => $.evolve({ tag: value, error: null }),
    Review: ($, { change }) => $.evolve({ review: change, error: null }),
    Cancel: ($) => $.evolve({ review: null, error: null }),
    Confirm: ($) => {
      const change = $.model.review
      if (!change) return $.model
      return $.run(
        EditRelease.make(change).pipe(
          Command.match({
            onSuccess: () => messages.Saved(),
            onFailure: (err) =>
              err._tag === 'UnauthorizedError'
                ? messages.Expired()
                : messages.Failed({ reason: err.message }),
          }),
        ),
      )
    },
    Saved: ($) =>
      $.evolve({ open: false, tag: '', review: null, error: null }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: { id: 'release-updated', title: 'Release updated', type: 'success' },
      }),
    Failed: ($, { reason }) => $.evolve({ error: reason }),
    Expired: ($) => $.emit({ _tag: 'SessionExpired' }),
  },
  view: (h, model) => {
    const { format, name, version, yanked, tags } = h.props
    const { review } = model
    const busy = h.isRunning(EditRelease)
    const tag = model.tag.trim()
    const previous = Object.hasOwn(tags, tag) ? tags[tag]! : null
    const coords = { format, name, version }
    const action = (change: ReleaseChange, disabled = false) =>
      h.button
        .class(change.action === 'yank' || change.action === 'untag' ? 'btn btn-sm btn-danger' : 'btn btn-sm')
        .attr('type', 'button')
        .disabled(disabled || busy)
        .on('click', messages.Review({ change }))
        .children(prompts[change.action])
    return h.div.class('release-actions').children(
      h.button
        .class('btn btn-sm')
        .attrs({ type: 'button', 'aria-expanded': model.open ? 'true' : 'false' })
        .disabled(busy)
        .on('click', messages.Toggle())
        .children(TagIcon(h, 14), 'Manage release'),
      model.open
        ? h.section
            .class('release-panel')
            .attr('aria-label', 'Release actions')
            .children(
              h.strong.class('mono').children(name + ' · ' + version),
              review
                ? h.div.class('release-options').children(
                    h.p.attr('role', 'status').children(explanation(review)),
                    h.button
                      .class('btn btn-sm')
                      .attrs({ type: 'button', autofocus: '' })
                      .disabled(busy)
                      .on('click', messages.Cancel())
                      .children('Cancel'),
                    h.button
                      .class(
                        review.action === 'yank' || review.action === 'untag'
                          ? 'btn btn-danger-solid btn-sm'
                          : 'btn btn-primary btn-sm',
                      )
                      .attr('type', 'button')
                      .disabled(busy)
                      .on('click', messages.Confirm())
                      .children(busy ? 'Saving…' : 'Confirm ' + prompts[review.action].toLowerCase()),
                  )
                : h.div.class('release-options').children(
                    format === 'npm' || format === 'oci'
                      ? h.div.class('release-tags').children(
                          h.input
                            .class('input mono')
                            .attrs({
                              type: 'text',
                              'aria-label': 'Tag name',
                              placeholder: 'Tag name, e.g. stable',
                              maxlength: '128',
                              autocomplete: 'off',
                            })
                            .value(model.tag)
                            .on('input', ({ value }) => messages.Input({ value })),
                          previous === version
                            ? action({ ...coords, action: 'untag', tag, previous })
                            : action({ ...coords, action: 'tag', tag, previous }, !tag),
                        )
                      : null,
                    format !== 'oci' ? action({ ...coords, action: yanked ? 'restore' : 'yank' }) : null,
                  ),
              model.error
                ? h.div.class('alert alert-danger').attr('role', 'alert').children(model.error)
                : null,
            )
        : null,
    )
  },
})
