import { Effect, Layer } from 'effect'
import * as Component from 'effect/ui/Component'
import * as Router from 'effect/ui/Router'
import * as HtmlLocator from 'effect/ui/html/testing/HtmlLocator'
import * as HtmlPlay from 'effect/ui/html/testing/HtmlPlay'
import * as Locator from 'effect/ui/testing/Locator'
import * as TestHost from 'effect/ui/testing/TestHost'
import { describe, expect, it } from 'vitest'
import { AppNoDeps, AppServicesLayer } from '../components/App.ts'
import type { PackageInfo, TokenInfo } from '../domain/schemas.ts'
import { AppRoute } from '../routes.ts'
import { FlarehouseApi, type MemorySeed } from '../services/api.ts'
import { Clipboard } from '../services/clipboard.ts'
import { ThemeStore } from '../services/theme.ts'

const SAMPLE_PACKAGES: ReadonlyArray<PackageInfo> = [
  {
    format: 'npm',
    name: '@acme/ui',
    updatedAt: '2026-12-20T10:00:00.000Z',
    tags: { latest: '1.2.0', next: '1.3.0-rc.1' },
    releases: [
      {
        version: '1.2.0',
        createdAt: '2026-12-19T10:00:00.000Z',
        publisher: 'owner',
        metadata: { description: 'Accessible UI primitives', license: 'MIT' },
        files: [
          {
            name: 'ui-1.2.0.tgz',
            size: 14_336,
            sha256: '1'.repeat(64),
            contentType: 'application/gzip',
          },
        ],
      },
      {
        version: '1.3.0-rc.1',
        createdAt: '2026-12-20T10:00:00.000Z',
        publisher: 'tok_ci',
        metadata: {},
        files: [
          {
            name: 'ui-1.3.0-rc.1.tgz',
            size: 15_360,
            sha256: '2'.repeat(64),
            contentType: 'application/gzip',
          },
        ],
      },
    ],
  },
  {
    format: 'cargo',
    name: 'harbor-core',
    updatedAt: '2026-12-18T08:30:00.000Z',
    tags: { latest: '0.4.1' },
    releases: [
      {
        version: '0.4.1',
        createdAt: '2026-12-18T08:30:00.000Z',
        publisher: 'owner',
        metadata: {},
        files: [
          {
            name: 'harbor-core-0.4.1.crate',
            size: 32_768,
            sha256: '3'.repeat(64),
            contentType: 'application/octet-stream',
          },
        ],
      },
    ],
  },
]

const EXISTING_TOKEN: TokenInfo = {
  id: 'tok_ci',
  name: 'CI npm reader',
  grants: [{ format: 'npm', pattern: '@acme/*', actions: ['read'] }],
  createdAt: '2026-12-10T00:00:00.000Z',
  expiresAt: null,
}

const AppTest = AppNoDeps.pipe(Component.provide(AppServicesLayer))

const makeTestLayer = (seed: MemorySeed, initialUrl: string = '/', copied: Array<string> = []) =>
  Layer.mergeAll(
    FlarehouseApi.layerMemory(seed),
    Clipboard.layerMemory(copied),
    ThemeStore.layerMemory('system'),
    Router.memory({ routes: AppRoute, url: initialUrl }),
  ).pipe(Layer.provideMerge(TestHost.layer()))

const mountTestApp = () =>
  Effect.gen(function* () {
    const { route } = yield* Router.props(AppRoute)
    return yield* HtmlPlay.make(AppTest, { route, origin: 'http://127.0.0.1:8787' })
  })

describe('Flarehouse console end-to-end flows', () => {
  it('signs in, follows paged catalog cursors, searches, and inspects full package detail & SRI integrity', async () => {
    const copied: Array<string> = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const play = yield* mountTestApp()
          const tokenInput = Locator.attr('type', 'password')
          const signInBtn = HtmlLocator.role('button', { name: 'Sign in' })

          // Rejects wrong token
          yield* play.type(tokenInput, 'wrong-secret')
          yield* play.click(signInBtn)
          yield* play.expect(HtmlLocator.role('alert')).toHaveText('Invalid token')

          // Accepts owner token and collects all cursor pages (pageSize: 1 across 2 packages)
          yield* play.type(tokenInput, 'owner-secret-token')
          yield* play.click(signInBtn)
          yield* play.expect(Locator.text('@acme/ui')).toExist()
          yield* play.expect(Locator.text('harbor-core')).toExist()

          // Filter by search query
          const searchBox = HtmlLocator.role('searchbox', { name: 'Search packages' })
          yield* play.type(searchBox, 'harbor')
          yield* play.expect(Locator.text('harbor-core')).toExist()
          yield* play.expect(Locator.text('Showing 1 of 2')).toExist()
          yield* play.expect(Locator.text('@acme/ui')).toBeAbsent()

          // Clear search and navigate to @acme/ui detail (lazy chunk loads cleanly)
          yield* play.type(searchBox, '')
          const pkgRoute = AppRoute.Package({
            search: { format: 'npm', name: '@acme/ui', version: '1.2.0' },
          })
          const pkgHref = AppRoute.print(pkgRoute)
          yield* play.expect(HtmlLocator.role('link', { name: /@acme\/ui/ })).toHaveAttribute('href', pkgHref)
          const router = yield* Router.Router
          yield* router.push(pkgRoute)
          yield* play.expect(Locator.text('bun add @acme/ui@1.2.0')).toExist()
          // Full metadata from /api/package is displayed
          yield* play.expect(Locator.text('Accessible UI primitives')).toExist()

          // Copy install snippet
          yield* play.click(HtmlLocator.role('button', { name: 'Copy Install with Bun or npm' }))
          expect(copied.some((entry) => entry.includes('bun add @acme/ui@1.2.0'))).toBe(true)

          yield* play.click(HtmlLocator.role('button', { name: 'Copy Bun CI install' }))
          expect(copied).toContain(
            'BUN_CONFIG_CONNECT_ATTEMPT_DELAY_MS=0 bun install --frozen-lockfile --ignore-scripts',
          )

          // Switch to Files & Integrity tab, toggle SRI base64, copy SRI integrity, verify download link
          yield* play.click(HtmlLocator.role('tab', { name: /Files & Integrity/ }))
          yield* play.expect(Locator.text('ui-1.2.0.tgz')).toExist()
          yield* play.click(HtmlLocator.role('button', { name: 'SRI base64' }))
          yield* play.click(HtmlLocator.role('button', { name: 'Copy SRI integrity' }))
          expect(copied.some((entry) => entry.startsWith('sha256-'))).toBe(true)
          yield* play
            .expect(HtmlLocator.role('link', { name: 'Download' }))
            .toHaveAttribute('href', '/api/file?format=npm&name=%40acme%2Fui&version=1.2.0&file=ui-1.2.0.tgz')

          // Switch to Versions tab
          yield* play.click(HtmlLocator.role('tab', { name: /Versions/ }))
          yield* play.expect(Locator.text('1.3.0-rc.1')).toExist()
        }),
      ).pipe(
        Effect.provide(
          makeTestLayer(
            {
              ownerToken: 'owner-secret-token',
              pageSize: 1,
              packages: SAMPLE_PACKAGES,
              tokens: [{ secret: 'scoped-read-secret', info: EXISTING_TOKEN }],
            },
            '/',
            copied,
          ),
        ),
      ),
    )
  })

  it('creates a token using a preset, reveals secret once, dismisses, revokes, and clears toasts on sign-out', async () => {
    const copied: Array<string> = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const play = yield* mountTestApp()

          // Open create dialog and apply CI publisher preset
          yield* play.click(HtmlLocator.role('button', { name: 'New token' }))
          yield* play.click(HtmlLocator.role('button', { name: 'CI publisher' }))
          yield* play.type(HtmlLocator.role('textbox', { name: 'Token name' }), 'Deploy bot')
          yield* play.type(HtmlLocator.role('textbox', { name: 'Package pattern' }), '@acme/*')
          yield* play.click(HtmlLocator.role('button', { name: 'Create token' }))

          // Secret is revealed once
          yield* play.expect(Locator.text('flr_test_2_secret')).toExist()
          yield* play.click(HtmlLocator.role('button', { name: 'Copy secret' }))
          expect(copied).toContain('flr_test_2_secret')

          // Dismiss reveal panel clears secret from view
          yield* play.click(HtmlLocator.role('button', { name: "I've saved it" }))
          yield* play.expect(Locator.text('flr_test_2_secret')).toBeAbsent()

          // New token appears in list
          yield* play.expect(Locator.text('Deploy bot')).toExist()

          // Revoke existing token via AlertDialog confirmation
          yield* play.click(HtmlLocator.role('button', { name: 'Revoke CI npm reader' }))
          yield* play.expect(HtmlLocator.role('alertdialog')).toExist()
          yield* play.click(HtmlLocator.role('button', { name: 'Revoke token' }))
          yield* play.expect(HtmlLocator.role('heading', { name: 'CI npm reader' })).toBeAbsent()
          yield* play.expect(Locator.text('Revoked "CI npm reader"')).toExist()

          // Signing out resets ToastProvider so owner toasts do not linger on login
          yield* play.click(HtmlLocator.role('button', { name: 'Sign out' }))
          yield* play.expect(Locator.text('Revoked "CI npm reader"')).toBeAbsent()
        }),
      ).pipe(
        Effect.provide(
          makeTestLayer(
            {
              initialSession: {
                id: 'owner',
                owner: true,
                grants: [{ format: '*', pattern: '*', actions: ['read', 'publish', 'manage'] }],
              },
              packages: SAMPLE_PACKAGES,
              tokens: [{ secret: 'scoped-read-secret', info: EXISTING_TOKEN }],
            },
            '/tokens',
            copied,
          ),
        ),
      ),
    )
  })

  it('enforces permissions-aware UI for scoped non-owner token sessions', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const play = yield* mountTestApp()

          // Non-owner sees only permitted packages
          yield* play.expect(Locator.text('@acme/ui')).toExist()
          yield* play.expect(Locator.text('harbor-core')).toBeAbsent()

          // Navigate to Session view via g t keyboard sequence
          yield* play
            .expect(HtmlLocator.role('link', { name: 'Session' }))
            .toHaveAttribute('href', AppRoute.Tokens.href())
          yield* play.press('g', { timeStamp: 0 })
          yield* play.press('t', { timeStamp: 120 })
          yield* play.expect(Locator.text('Active token: tok_ci')).toExist()
          yield* play.expect(HtmlLocator.role('button', { name: 'New token' })).toBeAbsent()

          // Theme toggle cycles data-theme cleanly
          yield* play.click(HtmlLocator.role('button', { name: /Theme: System/ }))
          yield* play.expect(HtmlLocator.role('button', { name: /Theme: Light/ })).toExist()
          yield* play.click(HtmlLocator.role('button', { name: /Theme: Light/ }))
          yield* play.expect(HtmlLocator.role('button', { name: /Theme: Dark/ })).toExist()

          // Keyboard shortcut opens lazy shortcuts dialog, Close button dismisses it
          yield* play.press('?')
          yield* play.expect(HtmlLocator.role('dialog', { name: 'Keyboard shortcuts' })).toExist()
          yield* play.click(HtmlLocator.role('button', { name: 'Close' }))
          yield* play.expect(HtmlLocator.role('dialog', { name: 'Keyboard shortcuts' })).toBeAbsent()
        }),
      ).pipe(
        Effect.provide(
          makeTestLayer(
            {
              initialSession: {
                id: 'tok_ci',
                owner: false,
                grants: EXISTING_TOKEN.grants,
              },
              packages: SAMPLE_PACKAGES,
              tokens: [{ secret: 'scoped-read-secret', info: EXISTING_TOKEN }],
            },
            '/',
          ),
        ),
      ),
    )
  })
})
