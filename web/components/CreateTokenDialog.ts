import { Schema } from 'effect'
import * as Command from 'effect/ui/Command'
import * as UiSchema from 'effect/ui/UiSchema'
import * as Html from 'effect/ui/html/Html'
import { Button } from 'effect/ui/kit/Button'
import { Checkbox } from 'effect/ui/kit/Checkbox'
import { Dialog } from 'effect/ui/kit/Dialog'
import { Field } from 'effect/ui/kit/Field'
import { Form } from 'effect/ui/kit/Form'
import { Input } from 'effect/ui/kit/Input'
import { actions, formats } from '../../src/contract.ts'
import { FORMAT_META } from '../domain/formatters.ts'
import { validateGrantPattern } from '../domain/permissions.ts'
import {
  type Action,
  ActionSchema,
  CreatedTokenSchema,
  type Grant,
  type GrantFormat,
  GrantFormatSchema,
} from '../domain/schemas.ts'
import { CreateToken } from '../services/commands.ts'
import { AlertIcon, CheckIcon, CloseIcon, PlusIcon, TrashIcon } from './icons.ts'
import { StyledSelect } from './kit.ts'

const ExpiryPresetSchema = Schema.Literals(['never', '7d', '30d', '90d', '365d', 'custom'])
type ExpiryPreset = typeof ExpiryPresetSchema.Type

const GrantPresetSchema = Schema.Literals(['read-all', 'ci-publish', 'scoped-read'])

const GrantRowDraftSchema = Schema.Struct({
  rowId: Schema.String,
  format: GrantFormatSchema,
  pattern: Schema.String,
  actions: Schema.Array(ActionSchema),
})
type GrantRowDraft = typeof GrantRowDraftSchema.Type

const FORMAT_ITEMS: ReadonlyArray<{ readonly value: GrantFormat; readonly label: string }> = [
  { value: '*', label: 'All formats (*)' },
  ...formats.map((fmt) => ({ value: fmt, label: FORMAT_META[fmt].label })),
]

const EXPIRY_ITEMS: ReadonlyArray<{ readonly value: ExpiryPreset; readonly label: string }> = [
  { value: 'never', label: 'No expiration' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: '90d', label: '90 days' },
  { value: '365d', label: '1 year' },
  { value: 'custom', label: 'Custom date (UTC)' },
]

export const CreateTokenDialogMessage = UiSchema.TaggedEnum({
  RequestedClose: {},
  UpdatedName: { name: Schema.String },
  SelectedExpiry: { preset: ExpiryPresetSchema },
  ToggledExpiryOpen: { open: Schema.Boolean },
  UpdatedCustomExpiry: { value: Schema.String },
  AppliedPreset: { preset: GrantPresetSchema },
  AddedGrantRow: {},
  RemovedGrantRow: { rowId: Schema.String },
  SelectedGrantFormat: { rowId: Schema.String, format: GrantFormatSchema },
  ToggledGrantFormatOpen: { rowId: Schema.NullOr(Schema.String) },
  UpdatedGrantPattern: { rowId: Schema.String, pattern: Schema.String },
  ToggledGrantAction: { rowId: Schema.String, action: ActionSchema, checked: Schema.Boolean },
  SubmittedForm: {},
  SucceededCreate: { created: CreatedTokenSchema },
  FailedCreate: { reason: Schema.String },
  SessionExpired: {},
})

export const CreateTokenDialogEvents = UiSchema.TaggedEnum({
  Closed: {},
  Created: { created: CreatedTokenSchema },
  SessionExpired: {},
})

const defaultGrantRow = (index: number): GrantRowDraft => ({
  rowId: `g-${index}`,
  format: '*',
  pattern: '*',
  actions: ['read'],
})

const resolveExpiresAt = (
  preset: ExpiryPreset,
  customDate: string,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false; readonly error: string } => {
  if (preset === 'never') return { ok: true, value: null }
  if (preset === 'custom') {
    const trimmed = customDate.trim()
    if (trimmed.length === 0) {
      return { ok: false, error: 'Choose an expiration date or select No expiration.' }
    }
    const iso = trimmed.includes('T') ? trimmed : `${trimmed}T23:59:59.000Z`
    const parsed = Date.parse(iso)
    if (!Number.isFinite(parsed)) {
      return { ok: false, error: 'Enter a valid date in YYYY-MM-DD format.' }
    }
    if (parsed <= Date.now()) {
      return { ok: false, error: 'Expiration date must be in the future.' }
    }
    return { ok: true, value: new Date(parsed).toISOString() }
  }
  const days = preset === '7d' ? 7 : preset === '30d' ? 30 : preset === '90d' ? 90 : 365
  return { ok: true, value: new Date(Date.now() + days * 86_400_000).toISOString() }
}

export const CreateTokenDialog = Html.component({
  name: 'CreateTokenDialog',
  props: Schema.Struct({ open: Schema.Boolean }),
  model: Schema.Struct({
    name: Schema.String,
    expiryPreset: ExpiryPresetSchema,
    expiryOpen: Schema.Boolean,
    customExpiry: Schema.String,
    grants: Schema.Array(GrantRowDraftSchema),
    nextRowId: Schema.Number,
    openFormatRowId: Schema.NullOr(Schema.String),
    validationError: Schema.NullOr(Schema.String),
    serverError: Schema.NullOr(Schema.String),
  }),
  message: CreateTokenDialogMessage,
  events: CreateTokenDialogEvents,
}).make({
  init: () => ({
    name: '',
    expiryPreset: '90d' as const,
    expiryOpen: false,
    customExpiry: '',
    grants: [defaultGrantRow(1)],
    nextRowId: 2,
    openFormatRowId: null,
    validationError: null,
    serverError: null,
  }),
  update: {
    RequestedClose: ($) => $.emit(CreateTokenDialogEvents.Closed()),
    UpdatedName: ($, { name }) => $.evolve({ name, validationError: null, serverError: null }),
    SelectedExpiry: ($, { preset }) =>
      $.evolve({ expiryPreset: preset, expiryOpen: false, validationError: null }),
    ToggledExpiryOpen: ($, { open }) => $.evolve({ expiryOpen: open }),
    UpdatedCustomExpiry: ($, { value }) => $.evolve({ customExpiry: value, validationError: null }),
    AppliedPreset: ($, { preset }) => {
      const next = $.model.nextRowId
      const row: GrantRowDraft =
        preset === 'ci-publish'
          ? { rowId: `g-${next}`, format: 'npm', pattern: '@org/*', actions: ['read', 'publish'] }
          : preset === 'scoped-read'
            ? { rowId: `g-${next}`, format: 'npm', pattern: '@org/*', actions: ['read'] }
            : { rowId: `g-${next}`, format: '*', pattern: '*', actions: ['read'] }
      return $.evolve({
        grants: [row],
        nextRowId: next + 1,
        openFormatRowId: null,
        validationError: null,
      })
    },
    AddedGrantRow: ($) =>
      $.evolve({
        grants: (rows) => [...rows, defaultGrantRow($.model.nextRowId)],
        nextRowId: (n) => n + 1,
        validationError: null,
      }),
    RemovedGrantRow: ($, { rowId }) =>
      $.evolve({
        grants: (rows) => (rows.length <= 1 ? rows : rows.filter((r) => r.rowId !== rowId)),
        openFormatRowId: (current) => (current === rowId ? null : current),
        validationError: null,
      }),
    SelectedGrantFormat: ($, { rowId, format }) =>
      $.evolve({
        grants: (rows) => rows.map((r) => (r.rowId === rowId ? { ...r, format } : r)),
        openFormatRowId: null,
      }),
    ToggledGrantFormatOpen: ($, { rowId }) => $.evolve({ openFormatRowId: rowId }),
    UpdatedGrantPattern: ($, { rowId, pattern }) =>
      $.evolve({
        grants: (rows) => rows.map((r) => (r.rowId === rowId ? { ...r, pattern } : r)),
        validationError: null,
      }),
    ToggledGrantAction: ($, { rowId, action, checked }) =>
      $.evolve({
        grants: (rows) =>
          rows.map((r) => {
            if (r.rowId !== rowId) return r
            const set = new Set<Action>(r.actions)
            if (checked) {
              set.add(action)
            } else {
              set.delete(action)
            }
            return { ...r, actions: actions.filter((a) => set.has(a)) }
          }),
        validationError: null,
      }),
    SubmittedForm: ($) => {
      const trimmedName = $.model.name.trim()
      if (trimmedName.length === 0) {
        return $.evolve({ validationError: 'Give this token a descriptive name.' })
      }
      const expiry = resolveExpiresAt($.model.expiryPreset, $.model.customExpiry)
      if (!expiry.ok) {
        return $.evolve({ validationError: expiry.error })
      }
      const parsedGrants: Array<Grant> = []
      for (let i = 0; i < $.model.grants.length; i++) {
        const row = $.model.grants[i]!
        const patternErr = validateGrantPattern(row.pattern)
        if (patternErr !== null) {
          return $.evolve({ validationError: `Grant #${i + 1}: ${patternErr}` })
        }
        if (row.actions.length === 0) {
          return $.evolve({
            validationError: `Grant #${i + 1}: select at least one permission (read, publish, or manage).`,
          })
        }
        parsedGrants.push({
          format: row.format,
          pattern: row.pattern.trim(),
          actions: row.actions,
        })
      }

      return $.evolve({ validationError: null, serverError: null }).run(
        CreateToken.make({
          name: trimmedName,
          grants: parsedGrants,
          expiresAt: expiry.value,
        }).pipe(
          Command.match({
            onSuccess: (created) => CreateTokenDialogMessage.SucceededCreate({ created }),
            onFailure: (err) =>
              err._tag === 'UnauthorizedError'
                ? CreateTokenDialogMessage.SessionExpired()
                : CreateTokenDialogMessage.FailedCreate({ reason: err.message }),
          }),
        ),
      )
    },
    SucceededCreate: ($, { created }) =>
      $.set({
        name: '',
        expiryPreset: '90d' as const,
        expiryOpen: false,
        customExpiry: '',
        grants: [defaultGrantRow(1)],
        nextRowId: 2,
        openFormatRowId: null,
        validationError: null,
        serverError: null,
      }).emit(CreateTokenDialogEvents.Created({ created })),
    FailedCreate: ($, { reason }) => $.evolve({ serverError: reason }),
    SessionExpired: ($) => $.emit(CreateTokenDialogEvents.SessionExpired()),
  },
  view: (h, model) => {
    const busy = h.isRunning(CreateToken)
    const errorMsg = model.serverError ?? model.validationError

    return Dialog(h, {
      props: { open: h.props.open },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => (busy ? undefined : CreateTokenDialogMessage.RequestedClose()),
        Settled: () => undefined,
      },
      view: (dialog) =>
        h.div.class('display-contents').children(
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.class('dialog-backdrop')),
            dialog.viewport(h.div.class('dialog-viewport')).children(
              dialog.popup(h.div.class('dialog-popup')).children(
                h.div
                  .class('dialog-header')
                  .children(
                    h.div(
                      dialog.title(h.h2.class('dialog-title')).children('Create access token'),
                      dialog
                        .description(h.p.class('dialog-desc'))
                        .children(
                          'Grant least-privilege permissions per protocol and package pattern. The secret is shown once.',
                        ),
                    ),
                    dialog
                      .close(
                        h.button
                          .class('btn btn-ghost btn-icon-sm')
                          .attr('aria-label', 'Close')
                          .disabled(busy),
                      )
                      .children(CloseIcon(h, 16)),
                  ),
                Form(h, {
                  onEmit: { Submitted: () => CreateTokenDialogMessage.SubmittedForm() },
                  view: (form) =>
                    form.root(h.form.class('form-stack').attr('novalidate', '')).children(
                      Field(h, {
                        key: 'token-name',
                        props: { disabled: busy },
                        view: (field) =>
                          field.root(h.div.class('field')).children(
                            field.label(h.label.class('field-label')).children('Token name'),
                            Input(h, {
                              element: field
                                .control(h.input.class('input'))
                                .attr('placeholder', 'e.g. CI publisher for @org/*'),
                              props: { value: model.name, disabled: busy },
                              onUpdate: ({ value }) => CreateTokenDialogMessage.UpdatedName({ name: value }),
                            }),
                          ),
                      }),
                      h.div.class('field').children(
                        h.span.class('field-label').children('Expiration'),
                        StyledSelect(h, {
                          key: 'token-expiry',
                          ariaLabel: 'Token expiration',
                          open: model.expiryOpen,
                          value: model.expiryPreset,
                          items: EXPIRY_ITEMS,
                          disabled: busy,
                          triggerClass: 'select-trigger select-trigger-full',
                          onPick: (preset) => CreateTokenDialogMessage.SelectedExpiry({ preset }),
                          onOpenChange: (open) => CreateTokenDialogMessage.ToggledExpiryOpen({ open }),
                        }),
                        model.expiryPreset === 'custom'
                          ? h.input
                              .class('input mono')
                              .attrs({ type: 'date', 'aria-label': 'Custom expiration date (UTC)' })
                              .value(model.customExpiry)
                              .disabled(busy)
                              .on('input', ({ value }) =>
                                CreateTokenDialogMessage.UpdatedCustomExpiry({ value }),
                              )
                          : null,
                      ),
                      h.div.class('field').children(
                        h.div
                          .class('flex-between')
                          .children(
                            h.span.class('field-label').children('Granular grants'),
                            h.button
                              .class('btn btn-ghost btn-sm')
                              .attr('type', 'button')
                              .disabled(busy)
                              .on('click', CreateTokenDialogMessage.AddedGrantRow())
                              .children(PlusIcon(h, 14), 'Add grant'),
                          ),
                        h.div.class('preset-row').children(
                          h.span.class('preset-label').children('Presets:'),
                          h.button
                            .class('preset-btn')
                            .attr('type', 'button')
                            .disabled(busy)
                            .on('click', CreateTokenDialogMessage.AppliedPreset({ preset: 'read-all' }))
                            .children('Read-only all'),
                          h.button
                            .class('preset-btn')
                            .attr('type', 'button')
                            .disabled(busy)
                            .on('click', CreateTokenDialogMessage.AppliedPreset({ preset: 'ci-publish' }))
                            .children('CI publisher'),
                          h.button
                            .class('preset-btn')
                            .attr('type', 'button')
                            .disabled(busy)
                            .on('click', CreateTokenDialogMessage.AppliedPreset({ preset: 'scoped-read' }))
                            .children('Scoped npm reader'),
                        ),
                        h.div.class('grant-builder').children(
                          model.grants.map((row) => {
                            const patternErr =
                              row.pattern.trim().length > 0 ? validateGrantPattern(row.pattern) : null
                            return h.div
                              .key(row.rowId)
                              .class('grant-row-card')
                              .children(
                                h.div.class('grant-row-top').children(
                                  StyledSelect(h, {
                                    key: `fmt-${row.rowId}`,
                                    ariaLabel: 'Grant format',
                                    open: model.openFormatRowId === row.rowId,
                                    value: row.format,
                                    items: FORMAT_ITEMS,
                                    disabled: busy,
                                    triggerClass: 'select-trigger select-trigger-full',
                                    onPick: (format) =>
                                      CreateTokenDialogMessage.SelectedGrantFormat({
                                        rowId: row.rowId,
                                        format,
                                      }),
                                    onOpenChange: (open) =>
                                      CreateTokenDialogMessage.ToggledGrantFormatOpen({
                                        rowId: open ? row.rowId : null,
                                      }),
                                  }),
                                  h.div.class('field').children(
                                    h.input
                                      .class('input mono')
                                      .attrs({
                                        type: 'text',
                                        'aria-label': 'Package pattern',
                                        'aria-invalid': patternErr !== null ? 'true' : undefined,
                                        placeholder: '*, @scope/*, or exact-name',
                                        spellcheck: 'false',
                                      })
                                      .value(row.pattern)
                                      .disabled(busy)
                                      .on('input', ({ value }) =>
                                        CreateTokenDialogMessage.UpdatedGrantPattern({
                                          rowId: row.rowId,
                                          pattern: value,
                                        }),
                                      ),
                                    patternErr !== null
                                      ? h.p.class('field-error').children(patternErr)
                                      : null,
                                  ),
                                  h.button
                                    .class('btn btn-ghost btn-icon')
                                    .attrs({ type: 'button', 'aria-label': 'Remove grant rule' })
                                    .disabled(busy || model.grants.length <= 1)
                                    .on(
                                      'click',
                                      CreateTokenDialogMessage.RemovedGrantRow({ rowId: row.rowId }),
                                    )
                                    .children(TrashIcon(h, 15)),
                                ),
                                h.div.class('grant-row-checks').children(
                                  actions.map((action) =>
                                    Checkbox(h, {
                                      key: `${row.rowId}-${action}`,
                                      props: {
                                        checked: row.actions.includes(action),
                                        disabled: busy,
                                      },
                                      onEmit: {
                                        Toggled: ({ checked }) =>
                                          CreateTokenDialogMessage.ToggledGrantAction({
                                            rowId: row.rowId,
                                            action,
                                            checked,
                                          }),
                                      },
                                      view: (cb) =>
                                        h.label
                                          .class('checkbox-label')
                                          .children(
                                            cb
                                              .root(h.button.class('checkbox-box'))
                                              .children(
                                                cb
                                                  .indicator(h.span.class('checkbox-indicator'))
                                                  .children(CheckIcon(h, 12)),
                                              ),
                                            h.span(action),
                                          ),
                                    }),
                                  ),
                                ),
                              )
                          }),
                        ),
                        h.p
                          .class('field-hint')
                          .children(
                            'Actions are independent: manage allows tags/yanking and never grants token administration.',
                          ),
                      ),
                      errorMsg !== null
                        ? h.div
                            .class('alert alert-danger')
                            .attr('role', 'alert')
                            .children(
                              AlertIcon(h, 16),
                              h.div.class('alert-body').children(h.p.class('alert-text').children(errorMsg)),
                            )
                        : null,
                      h.div.class('dialog-footer').children(
                        Button(h, {
                          element: dialog.close(h.button.class('btn')).disabled(busy),
                        }).children('Cancel'),
                        Button(h, {
                          element: h.button.class('btn btn-primary'),
                          props: { type: 'submit', disabled: busy },
                        }).children(busy ? 'Creating…' : 'Create token'),
                      ),
                    ),
                }),
              ),
            ),
          ),
        ),
    })
  },
})
