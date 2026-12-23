import { Schema } from 'effect'
import * as UiSchema from 'effect/ui/UiSchema'
import * as Html from 'effect/ui/html/Html'
import * as HtmlSubscription from 'effect/ui/html/HtmlSubscription'
import { SessionInfoSchema, ThemeModeSchema } from '../domain/schemas.ts'
import { AppRoute } from '../routes.ts'
import {
  CloseIcon,
  FlarehouseMark,
  KeyIcon,
  KeyboardIcon,
  LogOutIcon,
  MenuIcon,
  PackageIcon,
} from './icons.ts'
import { SourceLink, ThemeButton } from './ui.ts'

export const HeaderMessage = UiSchema.TaggedEnum({
  ToggledMobileMenu: {},
  ClosedMobileMenu: {},
  ClickedSignOut: {},
  ClickedCycleTheme: {},
  ClickedShortcuts: {},
})

export const HeaderEvents = UiSchema.TaggedEnum({
  RequestedSignOut: {},
  RequestedCycleTheme: {},
  RequestedShortcuts: {},
})

export const Header = Html.component({
  name: 'Header',
  props: Schema.Struct({
    session: SessionInfoSchema,
    activeSection: Schema.Literals(['packages', 'tokens']),
    theme: ThemeModeSchema,
    signingOut: Schema.Boolean,
  }),
  model: Schema.Struct({
    mobileOpen: Schema.Boolean,
  }),
  message: HeaderMessage,
  events: HeaderEvents,
}).make({
  init: () => ({ mobileOpen: false }),
  subscriptions: ({ model }) =>
    model.mobileOpen
      ? [HtmlSubscription.keySequences([{ key: 'Escape', message: HeaderMessage.ClosedMobileMenu() }])]
      : [],
  update: {
    ToggledMobileMenu: ($) => $.evolve({ mobileOpen: (open) => !open }),
    ClosedMobileMenu: ($) => $.evolve({ mobileOpen: false }),
    ClickedSignOut: ($) => $.evolve({ mobileOpen: false }).emit(HeaderEvents.RequestedSignOut()),
    ClickedCycleTheme: ($) => $.emit(HeaderEvents.RequestedCycleTheme()),
    ClickedShortcuts: ($) => $.evolve({ mobileOpen: false }).emit(HeaderEvents.RequestedShortcuts()),
  },
  view: (h, model) => {
    const { session, activeSection, theme, signingOut } = h.props
    const tokensLabel = session.owner ? 'Tokens' : 'Session'
    const sessionSummary = session.owner ? 'Owner' : session.id

    return h.header.class('topbar').children(
      h.div.class('topbar-inner').children(
        h.div.class('topbar-left').children(
          h.a
            .class('brand')
            .attr('href', AppRoute.Packages.href())
            .children(
              FlarehouseMark(h, 28),
              h.span('Flarehouse'),
              h.span.class('brand-sub').children('Artifact Registry'),
            ),
          h.nav
            .class('nav-links')
            .attr('aria-label', 'Primary')
            .children(
              h.a
                .class('nav-link')
                .attrs({
                  href: AppRoute.Packages.href(),
                  'aria-current': activeSection === 'packages' ? 'page' : undefined,
                })
                .children(PackageIcon(h, 15), 'Packages'),
              h.a
                .class('nav-link')
                .attrs({
                  href: AppRoute.Tokens.href(),
                  'aria-current': activeSection === 'tokens' ? 'page' : undefined,
                })
                .children(KeyIcon(h, 15), tokensLabel),
            ),
        ),
        h.div.class('topbar-right').children(
          SourceLink(h, 'nav-link desktop-only'),
          h.button
            .class('btn btn-ghost btn-icon desktop-only')
            .attrs({
              type: 'button',
              'aria-label': 'Keyboard shortcuts',
              title: 'Keyboard shortcuts (?)',
            })
            .on('click', HeaderMessage.ClickedShortcuts())
            .children(KeyboardIcon(h, 15)),
          ThemeButton(h, {
            mode: theme,
            onCycle: HeaderMessage.ClickedCycleTheme(),
            compact: true,
          }),
          h.span
            .class('session-pill')
            .attr('title', session.owner ? 'Signed in as registry owner' : `Token ${session.id}`)
            .children(
              h.span.class('session-dot').attr('aria-hidden', 'true'),
              h.span.class(session.owner ? undefined : 'mono').children(sessionSummary),
            ),
          h.button
            .class('btn btn-sm desktop-only')
            .attr('type', 'button')
            .disabled(signingOut)
            .on('click', HeaderMessage.ClickedSignOut())
            .children(LogOutIcon(h, 14), signingOut ? 'Signing out…' : 'Sign out'),
          h.button
            .class('btn btn-ghost btn-icon mobile-menu-btn')
            .attrs({
              type: 'button',
              'aria-label': model.mobileOpen ? 'Close navigation menu' : 'Open navigation menu',
              'aria-expanded': model.mobileOpen ? 'true' : 'false',
              'aria-controls': 'mobile-nav',
            })
            .on('click', HeaderMessage.ToggledMobileMenu())
            .children(model.mobileOpen ? CloseIcon(h, 18) : MenuIcon(h, 18)),
        ),
      ),
      model.mobileOpen
        ? h.div
            .attr('id', 'mobile-nav')
            .class('mobile-nav')
            .children(
              h.a
                .class('nav-link')
                .attrs({
                  href: AppRoute.Packages.href(),
                  'aria-current': activeSection === 'packages' ? 'page' : undefined,
                })
                .on('click', HeaderMessage.ClosedMobileMenu())
                .children(PackageIcon(h, 15), 'Packages'),
              h.a
                .class('nav-link')
                .attrs({
                  href: AppRoute.Tokens.href(),
                  'aria-current': activeSection === 'tokens' ? 'page' : undefined,
                })
                .on('click', HeaderMessage.ClosedMobileMenu())
                .children(KeyIcon(h, 15), tokensLabel),
              SourceLink(h, 'nav-link'),
              h.div.class('mobile-session-row').children(
                h.span.class('badge').children(session.owner ? 'Owner session' : `Token: ${session.id}`),
                h.button
                  .class('btn btn-sm')
                  .attr('type', 'button')
                  .disabled(signingOut)
                  .on('click', HeaderMessage.ClickedSignOut())
                  .children(LogOutIcon(h, 14), signingOut ? 'Signing out…' : 'Sign out'),
              ),
            )
        : null,
    )
  },
})
