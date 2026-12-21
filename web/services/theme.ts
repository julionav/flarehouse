import { Context, Effect, Layer } from 'effect'
import type { ThemeMode } from '../domain/schemas.ts'

const STORAGE_KEY = 'flarehouse-theme'

const parseTheme = (raw: string | null): ThemeMode =>
  raw === 'light' || raw === 'dark' || raw === 'system' ? raw : 'system'

export class ThemeStore extends Context.Service<
  ThemeStore,
  {
    readonly load: Effect.Effect<ThemeMode>
    readonly save: (mode: ThemeMode) => Effect.Effect<void>
  }
>()('flarehouse/web/ThemeStore') {
  static readonly layerBrowser = Layer.sync(ThemeStore, () =>
    ThemeStore.of({
      load: Effect.sync(() => {
        try {
          return parseTheme(globalThis.localStorage.getItem(STORAGE_KEY))
        } catch {
          return 'system' as const
        }
      }),
      save: (mode) =>
        Effect.sync(() => {
          try {
            if (mode === 'system') {
              globalThis.localStorage.removeItem(STORAGE_KEY)
            } else {
              globalThis.localStorage.setItem(STORAGE_KEY, mode)
            }
          } catch {
            // Storage may be unavailable in restricted contexts; fail silently.
          }
        }),
    }),
  )

  static readonly layerMemory = (initial: ThemeMode = 'system') =>
    Layer.sync(ThemeStore, () => {
      let current: ThemeMode = initial
      return ThemeStore.of({
        load: Effect.sync(() => current),
        save: (mode) =>
          Effect.sync(() => {
            current = mode
          }),
      })
    })
}
