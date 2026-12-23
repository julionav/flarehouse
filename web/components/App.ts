import { Layer, Option, Schema } from 'effect'
import * as AsyncResult from 'effect/reactivity/AsyncResult'
import * as Command from 'effect/ui/Command'
import * as Component from 'effect/ui/Component'
import * as Head from 'effect/ui/Head'
import * as Router from 'effect/ui/Router'
import * as UiSchema from 'effect/ui/UiSchema'
import * as Html from 'effect/ui/html/Html'
import * as HtmlHead from 'effect/ui/html/HtmlHead'
import * as HtmlSubscription from 'effect/ui/html/HtmlSubscription'
import { ToastProvider } from 'effect/ui/kit/Toast'
import { Toaster, ToasterRelay } from 'effect/ui/kit/Toaster'
import { SessionInfoSchema, ThemeModeSchema } from '../domain/schemas.ts'
import { AppRoute } from '../routes.ts'
import { FlarehouseApi } from '../services/api.ts'
import { Clipboard } from '../services/clipboard.ts'
import {
  CopySecret,
  CopyText,
  CreateToken,
  LoadTheme,
  RefreshPackages,
  RefreshSession,
  RefreshTokens,
  EditRelease,
  RevokeToken,
  SaveTheme,
  SignIn,
  SignOut,
} from '../services/commands.ts'
import { GetPackage, GetSession, ListPackages, ListTokens } from '../services/queries.ts'
import { ThemeStore } from '../services/theme.ts'
import { Header } from './Header.ts'
import { CloseIcon, FlarehouseMark } from './icons.ts'
import { LoginView } from './LoginView.ts'
import { ErrorPanel, LoadingListSkeleton, nextThemeMode } from './ui.ts'

const LazyPackagesView = Component.lazy('PackagesView', () =>
  import('./PackagesView.ts').then((m) => m.PackagesView),
)
const LazyPackageDetailView = Component.lazy('PackageDetailView', () =>
  import('./PackageDetailView.ts').then((m) => m.PackageDetailView),
)
const LazyTokensView = Component.lazy('TokensView', () => import('./TokensView.ts').then((m) => m.TokensView))
const LazyShortcutsDialog = Component.lazy('ShortcutsDialog', () =>
  import('./ShortcutsDialog.ts').then((m) => m.ShortcutsDialog),
)

const AppNavigation = Router.navigable(AppRoute)

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  LoadedTheme: { mode: ThemeModeSchema },
  CycledTheme: {},
  SignedIn: { session: SessionInfoSchema },
  RequestedSignOut: {},
  SucceededSignOut: {},
  FailedSignOut: { reason: Schema.String },
  SessionExpired: {},
  OpenedShortcuts: {},
  ClosedShortcuts: {},
  PressedGoPackages: {},
  PressedGoTokens: {},
  ClickedBackToPackages: {},
  ClickedRetrySession: {},
})

export const AppNoDeps = Html.component({
  name: 'FlarehouseApp',
  props: Schema.Struct({
    route: AppRoute,
    origin: Schema.String,
  }),
  model: Schema.Struct({
    route: AppRoute,
    theme: ThemeModeSchema,
    shortcutsOpen: Schema.Boolean,
    loginNotice: Schema.NullOr(Schema.String),
    signOutError: Schema.Boolean,
  }),
  message: AppMessage,
  queries: {
    session: {
      query: GetSession,
      args: () => ({}),
    },
  },
}).make({
  init: ($) =>
    $.set({
      route: $.props.route,
      theme: 'system' as const,
      shortcutsOpen: false,
      signOutError: false,
      loginNotice: null,
    }).run(LoadTheme.make().pipe(Command.map((mode) => AppMessage.LoadedTheme({ mode })))),
  head: ({ model }) => [
    Head.titleTemplate((title) => `${title} · Flarehouse`),
    HtmlHead.lang('en'),
    HtmlHead.htmlData('data-theme', model.theme),
  ],
  subscriptions: ({ model, props, queries }) => {
    const activeSession =
      AsyncResult.isSuccess(queries.session) && Option.isSome(queries.session.value)
        ? queries.session.value.value
        : null
    return [
      Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
      ...(activeSession !== null
        ? [
            Router.prefetch(AppRoute, {
              Packages: (route) => [
                Router.page(LazyPackagesView, { route, session: activeSession, origin: props.origin }),
              ],
              Package: (route) => [
                Router.page(LazyPackageDetailView, {
                  route,
                  session: activeSession,
                  origin: props.origin,
                }),
              ],
              Tokens: () => [Router.page(LazyTokensView, { session: activeSession })],
              NotFound: () => [],
            }),
            HtmlSubscription.keySequences([
              { keys: ['g', 'p'], message: AppMessage.PressedGoPackages() },
              { keys: ['g', 't'], message: AppMessage.PressedGoTokens() },
              { key: '?', message: AppMessage.OpenedShortcuts() },
            ]),
          ]
        : []),
    ]
  },
  update: {
    ChangedRoute: ($, { route }) => $.evolve({ route }),
    LoadedTheme: ($, { mode }) => $.evolve({ theme: mode }),
    CycledTheme: ($) => {
      const next = nextThemeMode($.model.theme)
      return $.evolve({ theme: next }).run(SaveTheme.make({ mode: next }).pipe(Command.asNoop))
    },
    SignedIn: ($) => $.evolve({ signOutError: false, loginNotice: null }),
    RequestedSignOut: ($) =>
      $.run(
        SignOut.make().pipe(
          Command.match({
            onSuccess: () => AppMessage.SucceededSignOut(),
            onFailure: (err) => AppMessage.FailedSignOut({ reason: err.message }),
          }),
        ),
      ),
    SucceededSignOut: ($) =>
      $.evolve({
        shortcutsOpen: false,
        signOutError: false,
        loginNotice: 'You have been signed out.',
      }).run(AppNavigation.Packages.replace().pipe(Command.asNoop)),
    FailedSignOut: ($) =>
      $.evolve({ signOutError: true, loginNotice: null, shortcutsOpen: false }).run(
        RefreshSession.make().pipe(Command.asNoop),
      ),
    SessionExpired: ($) =>
      $.evolve({
        shortcutsOpen: false,
        loginNotice: 'Your session expired or was revoked. Sign in again to continue.',
      }).run(RefreshSession.make().pipe(Command.asNoop)),
    OpenedShortcuts: ($) => $.evolve({ shortcutsOpen: true }),
    ClosedShortcuts: ($) => $.evolve({ shortcutsOpen: false }),
    PressedGoPackages: ($) => $.run(AppNavigation.Packages.push().pipe(Command.asNoop)),
    PressedGoTokens: ($) => $.run(AppNavigation.Tokens.push().pipe(Command.asNoop)),
    ClickedBackToPackages: ($) => $.run(AppNavigation.Packages.push().pipe(Command.asNoop)),
    ClickedRetrySession: ($) => $.run(RefreshSession.make().pipe(Command.asNoop)),
  },
  view: (h, model) => {
    const signingOut = h.isRunning(SignOut)
    const sessionKey =
      AsyncResult.isSuccess(h.queries.session) && Option.isSome(h.queries.session.value)
        ? h.queries.session.value.value.id
        : 'signed-out'

    const lazyFallback = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
      AsyncResult.isFailure(result)
        ? ErrorPanel(h, {
            title: 'Could not load view',
            message: 'A view module failed to load. Reload the page to retry.',
          })
        : LoadingListSkeleton(h, 4)

    const content = AsyncResult.match(h.queries.session, {
      onInitial: () =>
        h.div
          .class('login-shell')
          .children(
            h.div
              .class('login-card')
              .children(
                h.div
                  .class('login-brand')
                  .children(
                    FlarehouseMark(h, 34),
                    h.div(
                      h.h1.class('login-title').children('Flarehouse'),
                      h.p.class('login-desc').children('Checking active session…'),
                    ),
                  ),
                LoadingListSkeleton(h, 2),
              ),
          ),
      onFailure: ({ cause }) => {
        const err = AsyncResult.error(h.queries.session)
        const msg = Option.isSome(err) ? err.value.message : String(cause)
        return h.div.class('login-shell').children(
          h.div.class('login-card').children(
            h.div
              .class('login-brand')
              .children(
                FlarehouseMark(h, 34),
                h.div(
                  h.h1.class('login-title').children('Flarehouse'),
                  h.p.class('login-desc').children('Connection issue'),
                ),
              ),
            ErrorPanel(h, {
              title: 'Could not reach registry API',
              message: msg,
              onRetry: AppMessage.ClickedRetrySession(),
            }),
          ),
        )
      },
      onSuccess: ({ value: maybeSession }) =>
        Option.match(maybeSession, {
          onNone: () =>
            LoginView(h, {
              key: 'login-view',
              props: { theme: model.theme, notice: model.loginNotice },
              onEmit: {
                SignedIn: ({ session }) => AppMessage.SignedIn({ session }),
                RequestedCycleTheme: () => AppMessage.CycledTheme(),
              },
            }),
          onSome: (session) => {
            const activeSection = model.route._tag === 'Tokens' ? 'tokens' : 'packages'
            return h.div.class('app-shell').children(
              h.a.class('skip-link').attr('href', '#main-content').children('Skip to content'),
              Header(h, {
                key: 'app-header',
                props: { session, activeSection, theme: model.theme, signingOut },
                onEmit: {
                  RequestedSignOut: () => AppMessage.RequestedSignOut(),
                  RequestedCycleTheme: () => AppMessage.CycledTheme(),
                  RequestedShortcuts: () => AppMessage.OpenedShortcuts(),
                },
              }),
              h.main
                .attr('id', 'main-content')
                .attr('tabindex', '-1')
                .class('main-container')
                .children(
                  model.signOutError
                    ? h.p
                        .class('alert alert-danger')
                        .attr('role', 'alert')
                        .children(
                          'Could not sign out. Check your connection and try again. This session may still be active.',
                        )
                    : null,
                  AppRoute.match(model.route, {
                    Packages: (route) =>
                      LazyPackagesView(h, {
                        key: AppRoute.printPath(route),
                        props: { route, session, origin: h.props.origin },
                        onEmit: { SessionExpired: () => AppMessage.SessionExpired() },
                        fallback: lazyFallback,
                      }),
                    Package: (route) =>
                      LazyPackageDetailView(h, {
                        key: `${AppRoute.printPath(route)}:${route.search.format}:${route.search.name}`,
                        props: { route, session, origin: h.props.origin },
                        onEmit: { SessionExpired: () => AppMessage.SessionExpired() },
                        fallback: lazyFallback,
                      }),
                    Tokens: (route) =>
                      LazyTokensView(h, {
                        key: AppRoute.printPath(route),
                        props: { session },
                        onEmit: { SessionExpired: () => AppMessage.SessionExpired() },
                        fallback: lazyFallback,
                      }),
                    NotFound: () =>
                      h.section
                        .class('empty-box')
                        .children(
                          h.h1.class('empty-title').children('Page not found'),
                          h.p
                            .class('empty-text')
                            .children('That view does not exist in the Flarehouse console.'),
                          h.div
                            .class('empty-actions')
                            .children(
                              h.button
                                .class('btn btn-primary')
                                .attr('type', 'button')
                                .on('click', AppMessage.ClickedBackToPackages())
                                .children('Back to packages'),
                            ),
                        ),
                  }),
                ),
              model.shortcutsOpen
                ? LazyShortcutsDialog(h, {
                    key: 'shortcuts-dialog',
                    props: { open: model.shortcutsOpen },
                    onEmit: { Closed: () => AppMessage.ClosedShortcuts() },
                    fallback: () => h.div.class('display-contents'),
                  })
                : null,
            )
          },
        }),
    })

    return ToastProvider(h, {
      key: `toasts-${sessionKey}`,
      props: { limit: 3, swipeDirections: ['right'] },
      view: (toastProvider) =>
        h.div.class('display-contents').children(
          content,
          ToasterRelay(h, {}),
          toastProvider.viewport(h.div.class('toast-viewport')).children(
            toastProvider.toasts.map((toast) =>
              toastProvider.root({ element: h.div.class('toast'), toast }).children(
                h.div.children(
                  toastProvider
                    .title({ element: h.strong.class('toast-title'), toast })
                    .children(toast.title),
                  toast.description !== undefined
                    ? toastProvider
                        .description({ element: h.p.class('toast-desc'), toast })
                        .children(toast.description)
                    : null,
                ),
                toastProvider
                  .close({
                    element: h.button
                      .class('btn btn-ghost btn-icon-sm')
                      .attr('aria-label', 'Dismiss notification'),
                    toast,
                  })
                  .children(CloseIcon(h, 14)),
              ),
            ),
          ),
        ),
    })
  },
})

export const AppServicesLayer = Layer.mergeAll(
  GetSession.layer,
  ListPackages.layer,
  GetPackage.layer,
  ListTokens.layer,
  SignIn.layer,
  SignOut.layer,
  CreateToken.layer,
  EditRelease.layer,
  RevokeToken.layer,
  CopyText.layer,
  CopySecret.layer,
  LoadTheme.layer,
  SaveTheme.layer,
  RefreshPackages.layer,
  RefreshTokens.layer,
  RefreshSession.layer,
  Toaster.layer,
)

export const App = AppNoDeps.pipe(
  Component.provide(
    AppServicesLayer.pipe(
      Layer.provide(Layer.mergeAll(FlarehouseApi.layerHttp, Clipboard.layerBrowser, ThemeStore.layerBrowser)),
    ),
  ),
)
