import { Option, Redacted, Schema } from 'effect'
import * as AsyncResult from 'effect/reactivity/AsyncResult'
import * as Command from 'effect/ui/Command'
import * as Head from 'effect/ui/Head'
import * as UiSchema from 'effect/ui/UiSchema'
import * as Html from 'effect/ui/html/Html'
import { AlertDialog } from 'effect/ui/kit/AlertDialog'
import { ToastProvider } from 'effect/ui/kit/Toast'
import { formatDateTimeUtc, formatRelativeTime } from '../domain/formatters.ts'
import { isTokenExpired } from '../domain/permissions.ts'
import { CreatedTokenSchema, SessionInfoSchema, type TokenInfo, TokenInfoSchema } from '../domain/schemas.ts'
import { CopySecret, RefreshTokens, RevokeToken } from '../services/commands.ts'
import { ListTokens } from '../services/queries.ts'
import { CreateTokenDialog } from './CreateTokenDialog.ts'
import {
  AlertIcon,
  CheckIcon,
  CloseIcon,
  CopyIcon,
  KeyIcon,
  LockIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  TrashIcon,
} from './icons.ts'
import { ErrorPanel, GrantChip, LoadingListSkeleton } from './ui.ts'

export const TokensMessage = UiSchema.TaggedEnum({
  ClickedOpenCreate: {},
  ClosedCreate: {},
  CreatedToken: { created: CreatedTokenSchema },
  UpdatedFilter: { q: Schema.String },
  ClickedCopyRevealed: {},
  CompletedCopyRevealed: { ok: Schema.Boolean },
  ClickedDismissRevealed: {},
  RequestedOpenRevoke: { token: TokenInfoSchema },
  RequestedCloseRevoke: {},
  ConfirmedRevoke: {},
  SucceededRevoke: { name: Schema.String },
  FailedRevoke: { reason: Schema.String },
  ClickedRefresh: {},
  SessionExpired: {},
})

export const TokensEvents = UiSchema.TaggedEnum({
  SessionExpired: {},
})

export const TokensView = Html.component({
  name: 'TokensView',
  props: Schema.Struct({
    session: SessionInfoSchema,
  }),
  model: Schema.Struct({
    createOpen: Schema.Boolean,
    filter: Schema.String,
    revealed: Schema.NullOr(CreatedTokenSchema),
    copiedRevealed: Schema.Boolean,
    revokeTarget: Schema.NullOr(TokenInfoSchema),
  }),
  message: TokensMessage,
  events: TokensEvents,
  queries: {
    tokens: {
      query: ListTokens,
      args: ({ props }) => (props.session.owner ? {} : undefined),
      onChange: (result) =>
        Option.exists(AsyncResult.error(result), (err) => err._tag === 'UnauthorizedError')
          ? TokensMessage.SessionExpired()
          : undefined,
    },
  },
}).make({
  init: () => ({
    createOpen: false,
    filter: '',
    revealed: null,
    copiedRevealed: false,
    revokeTarget: null,
  }),
  head: ({ props }) => [Head.title(props.session.owner ? 'Access tokens' : 'Session permissions')],
  update: {
    ClickedOpenCreate: ($) =>
      $.model.revealed !== null
        ? $.send(ToastProvider, {
            _tag: 'RequestedAdd',
            toast: {
              id: 'save-current-token-first',
              title: 'Save or dismiss the current secret first',
              description: 'Creating another token would replace the one-time secret shown above.',
              type: 'warning',
              priority: 'high',
            },
          })
        : $.evolve({ createOpen: true }),
    ClosedCreate: ($) => $.evolve({ createOpen: false }),
    CreatedToken: ($, { created }) =>
      $.evolve({
        createOpen: false,
        revealed: created,
        copiedRevealed: false,
      }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: `token-created-${created.info.id}`,
          title: `Created token "${created.info.name}"`,
          description: 'Copy the secret now — it will not be shown again.',
          type: 'success',
        },
      }),
    UpdatedFilter: ($, { q }) => $.evolve({ filter: q }),
    ClickedCopyRevealed: ($) =>
      $.model.revealed === null
        ? $.model
        : $.run(
            CopySecret.make({ secret: $.model.revealed.token }).pipe(
              Command.map((ok) => TokensMessage.CompletedCopyRevealed({ ok })),
            ),
          ),
    CompletedCopyRevealed: ($, { ok }) =>
      $.evolve({ copiedRevealed: ok }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: 'copy-revealed-token',
          title: ok ? 'Token copied to clipboard' : 'Clipboard unavailable',
          description: ok ? undefined : 'Select and copy the token manually.',
          type: ok ? 'success' : 'error',
        },
      }),
    ClickedDismissRevealed: ($) => $.evolve({ revealed: null, copiedRevealed: false }),
    RequestedOpenRevoke: ($, { token }) => $.evolve({ revokeTarget: token }),
    RequestedCloseRevoke: ($) => $.evolve({ revokeTarget: null }),
    ConfirmedRevoke: ($) => {
      const target = $.model.revokeTarget
      if (target === null) return $.model
      return $.run(
        RevokeToken.make({ id: target.id }).pipe(
          Command.match({
            onSuccess: () => TokensMessage.SucceededRevoke({ name: target.name }),
            onFailure: (err) =>
              err._tag === 'UnauthorizedError'
                ? TokensMessage.SessionExpired()
                : TokensMessage.FailedRevoke({ reason: err.message }),
          }),
        ),
      )
    },
    SucceededRevoke: ($, { name }) =>
      $.evolve({ revokeTarget: null }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: `token-revoked-${name}`,
          title: `Revoked "${name}"`,
          type: 'success',
        },
      }),
    FailedRevoke: ($, { reason }) =>
      $.evolve({ revokeTarget: null }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: 'token-revoke-error',
          title: 'Could not revoke token',
          description: reason,
          type: 'error',
          priority: 'high',
        },
      }),
    ClickedRefresh: ($) => $.run(RefreshTokens.make().pipe(Command.asNoop)),
    SessionExpired: ($) => $.emit(TokensEvents.SessionExpired()),
  },
  view: (h, model) => {
    const { session } = h.props
    const revoking = h.isRunning(RevokeToken)

    if (!session.owner) {
      return h.section(
        h.div
          .class('page-head')
          .children(
            h.div(
              h.h1.class('page-title').children('Session permissions'),
              h.p
                .class('page-subtitle')
                .children(
                  'You are signed in with a scoped API token. Token administration requires owner credentials.',
                ),
            ),
          ),
        h.div
          .class('alert alert-accent mb-16')
          .children(
            LockIcon(h, 17),
            h.div
              .class('alert-body')
              .children(
                h.p.class('alert-title').children(`Active token: ${session.id}`),
                h.p
                  .class('alert-text')
                  .children(
                    'This session can only access packages and actions listed in the grants below. Sign in with the owner secret to create or revoke tokens.',
                  ),
              ),
          ),
        h.div
          .class('token-card')
          .children(
            h.h2.class('token-name').children('Granted scopes'),
            session.grants.length === 0
              ? h.p.class('field-hint').children('This token has no active grants.')
              : h.div
                  .class('grants-list')
                  .children(
                    session.grants.map((grant, i) =>
                      h.span
                        .key(`${grant.format}-${grant.pattern}-${i}`)
                        .class('display-contents')
                        .children(GrantChip(h, grant)),
                    ),
                  ),
          ),
      )
    }

    const renderTokenCard = (token: TokenInfo) => {
      const expired = isTokenExpired(token.expiresAt)
      return h.article
        .key(token.id)
        .class(expired ? 'token-card token-card-expired' : 'token-card')
        .children(
          h.div.class('token-card-head').children(
            h.div(
              h.h2.class('token-name').children(token.name),
              h.div.class('token-meta tabular').children(
                h.span.class('mono').children(token.id),
                h.span
                  .attr('title', formatDateTimeUtc(token.createdAt))
                  .children(`Created ${formatRelativeTime(token.createdAt)}`),
                token.expiresAt === null
                  ? h.span.class('badge').children('Never expires')
                  : expired
                    ? h.span
                        .class('badge badge-danger')
                        .attr('title', formatDateTimeUtc(token.expiresAt))
                        .children('Expired')
                    : h.span
                        .class('badge badge-warn')
                        .attr('title', formatDateTimeUtc(token.expiresAt))
                        .children(`Expires ${formatRelativeTime(token.expiresAt)}`),
              ),
            ),
            h.button
              .class('btn btn-danger btn-sm')
              .attrs({ type: 'button', 'aria-label': `Revoke ${token.name}` })
              .on('click', TokensMessage.RequestedOpenRevoke({ token }))
              .children(TrashIcon(h, 14), 'Revoke'),
          ),
          h.div
            .class('grants-list')
            .children(
              token.grants.map((grant, i) =>
                h.span.key(`${token.id}-g-${i}`).class('display-contents').children(GrantChip(h, grant)),
              ),
            ),
        )
    }

    const renderTokensList = (tokens: ReadonlyArray<TokenInfo>, waiting: boolean) => {
      if (tokens.length === 0) {
        return h.section
          .class('empty-box')
          .children(
            h.div.class('empty-icon').children(KeyIcon(h, 22)),
            h.h2.class('empty-title').children('No access tokens yet'),
            h.p
              .class('empty-text')
              .children(
                'Create a scoped token instead of sharing your owner secret with CI pipelines or local package managers.',
              ),
            h.div
              .class('empty-actions')
              .children(
                h.button
                  .class('btn btn-primary')
                  .attr('type', 'button')
                  .on('click', TokensMessage.ClickedOpenCreate())
                  .children(PlusIcon(h, 15), 'Create first token'),
              ),
          )
      }

      const needle = model.filter.trim().toLowerCase()
      const expiredCount = tokens.filter((t) => isTokenExpired(t.expiresAt)).length
      const activeCount = tokens.length - expiredCount
      const filtered =
        needle.length === 0
          ? tokens
          : tokens.filter(
              (t) =>
                t.name.toLowerCase().includes(needle) ||
                t.id.toLowerCase().includes(needle) ||
                t.grants.some(
                  (g) => g.pattern.toLowerCase().includes(needle) || g.format.toLowerCase().includes(needle),
                ),
            )

      return h.div.attr('aria-busy', waiting ? 'true' : 'false').children(
        h.div.class('filter-row mb-14').children(
          h.span
            .class('result-count tabular')
            .children(
              expiredCount > 0
                ? `${activeCount} active · ${expiredCount} expired`
                : `${activeCount} active ${activeCount === 1 ? 'token' : 'tokens'}`,
            ),
          tokens.length > 3
            ? h.div.class('input-wrap token-filter-box').children(
                h.span.class('input-icon-left').children(SearchIcon(h, 14)),
                h.input
                  .class('input input-has-left input-has-right')
                  .attrs({
                    type: 'search',
                    'aria-label': 'Filter tokens',
                    placeholder: 'Filter by name, ID, or pattern…',
                  })
                  .value(model.filter)
                  .on('input', ({ value }) => TokensMessage.UpdatedFilter({ q: value })),
                model.filter.length > 0
                  ? h.div.class('input-action-right').children(
                      h.button
                        .class('btn btn-ghost btn-icon-sm')
                        .attrs({ type: 'button', 'aria-label': 'Clear token filter' })
                        .on('click', TokensMessage.UpdatedFilter({ q: '' }))
                        .children(CloseIcon(h, 13)),
                    )
                  : null,
              )
            : null,
        ),
        filtered.length === 0
          ? h.section
              .class('empty-box')
              .children(
                h.h2.class('empty-title').children('No matching tokens'),
                h.p.class('empty-text').children(`No access tokens matched "${model.filter.trim()}".`),
              )
          : h.div.class('token-list').children(filtered.map(renderTokenCard)),
      )
    }

    return h.section(
      h.div
        .class('page-head')
        .children(
          h.div(
            h.h1.class('page-title').children('Access tokens'),
            h.p
              .class('page-subtitle')
              .children(
                'Create scoped tokens for CI/CD, developers, and MCP clients with granular format, pattern, and action grants.',
              ),
          ),
          h.div
            .class('page-actions')
            .children(
              h.button
                .class('btn btn-sm')
                .attr('type', 'button')
                .on('click', TokensMessage.ClickedRefresh())
                .children(RefreshIcon(h, 14), 'Refresh'),
              h.button
                .class('btn btn-primary btn-sm')
                .attr('type', 'button')
                .on('click', TokensMessage.ClickedOpenCreate())
                .children(PlusIcon(h, 14), 'New token'),
            ),
        ),
      model.revealed !== null
        ? h.section
            .class('reveal-card')
            .attr('role', 'region')
            .attr('aria-label', 'New access token secret')
            .children(
              h.div
                .class('reveal-head')
                .children(
                  h.div(
                    h.h2.class('reveal-title').children(`Save your new token "${model.revealed.info.name}"`),
                    h.p
                      .class('reveal-sub')
                      .children(
                        'This secret is displayed once and never stored by the browser. Copy it to your secret manager now.',
                      ),
                  ),
                  h.button
                    .class('btn btn-sm')
                    .attr('type', 'button')
                    .on('click', TokensMessage.ClickedDismissRevealed())
                    .children("I've saved it"),
                ),
              h.div.class('secret-box').children(
                h.code(Redacted.value(model.revealed.token)),
                h.button
                  .class('btn btn-primary btn-sm')
                  .attr('type', 'button')
                  .on('click', TokensMessage.ClickedCopyRevealed())
                  .children(
                    model.copiedRevealed ? CheckIcon(h, 14) : CopyIcon(h, 14),
                    model.copiedRevealed ? 'Copied' : 'Copy secret',
                  ),
              ),
            )
        : null,
      AsyncResult.match(h.queries.tokens, {
        onInitial: () => LoadingListSkeleton(h, 3),
        onFailure: ({ cause }) => {
          const err = AsyncResult.error(h.queries.tokens)
          const msg = Option.isSome(err) ? err.value.message : String(cause)
          return ErrorPanel(h, {
            title: 'Could not load access tokens',
            message: msg,
            onRetry: TokensMessage.ClickedRefresh(),
          })
        },
        onSuccess: ({ value, waiting }) => renderTokensList(value, waiting),
      }),
      CreateTokenDialog(h, {
        key: 'create-token-dialog',
        props: { open: model.createOpen },
        onEmit: {
          Closed: () => TokensMessage.ClosedCreate(),
          Created: ({ created }) => TokensMessage.CreatedToken({ created }),
          SessionExpired: () => TokensMessage.SessionExpired(),
        },
      }),
      AlertDialog(h, {
        key: 'revoke-token-dialog',
        props: { open: model.revokeTarget !== null },
        onEmit: {
          RequestedOpen: () => undefined,
          RequestedClose: () => (revoking ? undefined : TokensMessage.RequestedCloseRevoke()),
          Settled: () => undefined,
        },
        view: (alertDialog) =>
          h.div.class('display-contents').children(
            alertDialog.portal(h.div)?.children(
              alertDialog.backdrop(h.div.class('dialog-backdrop')),
              alertDialog.viewport(h.div.class('dialog-viewport')).children(
                alertDialog.popup(h.div.class('dialog-popup dialog-popup-sm')).children(
                  h.div
                    .class('dialog-header')
                    .children(
                      h.div(
                        alertDialog
                          .title(h.h2.class('dialog-title'))
                          .children(
                            model.revokeTarget !== null
                              ? `Revoke "${model.revokeTarget.name}"?`
                              : 'Revoke token?',
                          ),
                        alertDialog
                          .description(h.p.class('dialog-desc'))
                          .children(
                            'Any client or CI job authenticating with this token will immediately lose access. This action cannot be undone.',
                          ),
                      ),
                    ),
                  model.revokeTarget !== null
                    ? h.div
                        .class('alert alert-warn')
                        .children(
                          AlertIcon(h, 16),
                          h.div
                            .class('alert-body')
                            .children(h.p.class('alert-text mono').children(model.revokeTarget.id)),
                        )
                    : null,
                  h.div.class('dialog-footer').children(
                    alertDialog
                      .initialFocus(alertDialog.close(h.button.class('btn').disabled(revoking)))
                      .children('Cancel'),
                    h.button
                      .class('btn btn-danger-solid')
                      .attr('type', 'button')
                      .disabled(revoking)
                      .on('click', TokensMessage.ConfirmedRevoke())
                      .children(revoking ? 'Revoking…' : 'Revoke token'),
                  ),
                ),
              ),
            ),
          ),
      }),
    )
  },
})
