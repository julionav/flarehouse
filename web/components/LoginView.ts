import { Redacted, Schema } from 'effect'
import * as Command from 'effect/ui/Command'
import * as Head from 'effect/ui/Head'
import * as UiSchema from 'effect/ui/UiSchema'
import * as Html from 'effect/ui/html/Html'
import { Button } from 'effect/ui/kit/Button'
import { Field } from 'effect/ui/kit/Field'
import { Form } from 'effect/ui/kit/Form'
import { Input } from 'effect/ui/kit/Input'
import { SecretStringSchema, SessionInfoSchema, ThemeModeSchema } from '../domain/schemas.ts'
import { SignIn } from '../services/commands.ts'
import { AlertIcon, EyeIcon, EyeOffIcon, FlarehouseMark, LockIcon } from './icons.ts'
import { SourceLink, ThemeButton } from './ui.ts'

export const LoginMessage = UiSchema.TaggedEnum({
  UpdatedToken: { token: SecretStringSchema },
  ToggledReveal: {},
  SubmittedForm: {},
  SucceededSignIn: { session: SessionInfoSchema },
  FailedSignIn: { reason: Schema.String },
  ClickedCycleTheme: {},
})

export const LoginEvents = UiSchema.TaggedEnum({
  SignedIn: { session: SessionInfoSchema },
  RequestedCycleTheme: {},
})

const emptySecret = Redacted.make('')

export const LoginView = Html.component({
  name: 'LoginView',
  props: Schema.Struct({
    theme: ThemeModeSchema,
    notice: Schema.NullOr(Schema.String),
  }),
  model: Schema.Struct({
    token: SecretStringSchema,
    reveal: Schema.Boolean,
    validationError: Schema.NullOr(Schema.String),
    serverError: Schema.NullOr(Schema.String),
  }),
  message: LoginMessage,
  events: LoginEvents,
}).make({
  init: () => ({
    token: emptySecret,
    reveal: false,
    validationError: null,
    serverError: null,
  }),
  head: () => [Head.title('Sign in')],
  update: {
    UpdatedToken: ($, { token }) => $.evolve({ token, validationError: null, serverError: null }),
    ToggledReveal: ($) => $.evolve({ reveal: (reveal) => !reveal }),
    SubmittedForm: ($) => {
      const value = Redacted.value($.model.token).trim()
      if (value.length === 0) {
        return $.evolve({
          validationError: 'Enter your owner secret or an access token.',
          serverError: null,
        })
      }
      return $.evolve({ validationError: null, serverError: null }).run(
        SignIn.make({ token: Redacted.make(value) }).pipe(
          Command.match({
            onSuccess: (session) => LoginMessage.SucceededSignIn({ session }),
            onFailure: (err) => LoginMessage.FailedSignIn({ reason: err.message }),
          }),
        ),
      )
    },
    SucceededSignIn: ($, { session }) =>
      $.set({
        token: emptySecret,
        reveal: false,
        validationError: null,
        serverError: null,
      }).emit(LoginEvents.SignedIn({ session })),
    FailedSignIn: ($, { reason }) => $.evolve({ serverError: reason }),
    ClickedCycleTheme: ($) => $.emit(LoginEvents.RequestedCycleTheme()),
  },
  view: (h, model) => {
    const busy = h.isRunning(SignIn)
    const errorMessage = model.serverError ?? model.validationError

    return h.div.class('login-shell').children(
      h.div.class('login-topbar').children(
        ThemeButton(h, {
          mode: h.props.theme,
          onCycle: LoginMessage.ClickedCycleTheme(),
        }),
      ),
      h.main
        .attr('id', 'main-content')
        .class('login-card')
        .children(
          h.div
            .class('login-brand')
            .children(
              FlarehouseMark(h, 38),
              h.div(
                h.h1.class('login-title').children('Flarehouse'),
                h.p.class('login-desc').children('Sign in to your private artifact registry'),
              ),
            ),
          h.props.notice !== null
            ? h.div
                .class('alert alert-warn mb-14')
                .attr('role', 'status')
                .children(
                  AlertIcon(h, 16),
                  h.div.class('alert-body').children(h.p.class('alert-text').children(h.props.notice)),
                )
            : null,
          Form(h, {
            onEmit: { Submitted: () => LoginMessage.SubmittedForm() },
            view: (form) =>
              form.root(h.form.class('login-form').attr('novalidate', '')).children(
                Field(h, {
                  key: 'token-field',
                  props: { invalid: errorMessage !== null, disabled: busy, described: true },
                  view: (field) =>
                    field.root(h.div.class('field')).children(
                      field.label(h.label.class('field-label')).children('Owner secret or access token'),
                      h.div.class('input-wrap').children(
                        Input(h, {
                          element: field.control(h.input.class('input input-has-right mono')).attrs({
                            type: model.reveal ? 'text' : 'password',
                            autocomplete: 'off',
                            spellcheck: 'false',
                            placeholder: 'Paste your token…',
                            'aria-errormessage': errorMessage !== null ? 'login-error' : undefined,
                            autofocus: '',
                          }),
                          props: { value: Redacted.value(model.token), disabled: busy },
                          onUpdate: ({ value }) => LoginMessage.UpdatedToken({ token: Redacted.make(value) }),
                        }),
                        h.div.class('input-action-right').children(
                          h.button
                            .class('btn btn-ghost btn-icon-sm')
                            .attrs({
                              type: 'button',
                              'aria-label': model.reveal ? 'Hide token' : 'Show token',
                              'aria-pressed': model.reveal ? 'true' : 'false',
                            })
                            .disabled(busy)
                            .on('click', LoginMessage.ToggledReveal())
                            .children(model.reveal ? EyeOffIcon(h, 15) : EyeIcon(h, 15)),
                        ),
                      ),
                      field
                        .description(h.p.class('field-hint'))
                        .children('Granular API tokens are supported and show only permitted packages.'),
                    ),
                }),
                errorMessage !== null
                  ? h.div
                      .attr('id', 'login-error')
                      .class('alert alert-danger')
                      .attr('role', 'alert')
                      .children(
                        AlertIcon(h, 16),
                        h.div.class('alert-body').children(h.p.class('alert-text').children(errorMessage)),
                      )
                  : null,
                Button(h, {
                  element: h.button.class('btn btn-primary w-full'),
                  props: { type: 'submit', disabled: busy },
                }).children(busy ? 'Verifying session…' : 'Sign in'),
              ),
          }),
          h.div
            .class('login-note')
            .children(
              LockIcon(h, 15),
              h.span(
                'Tokens are exchanged for a same-origin HttpOnly session cookie and are never persisted in browser storage.',
              ),
            ),
        ),
      SourceLink(h, 'login-source'),
    )
  },
})
