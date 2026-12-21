import { Context, Effect, Layer } from 'effect'

export class Clipboard extends Context.Service<
  Clipboard,
  {
    readonly writeText: (text: string) => Effect.Effect<boolean>
  }
>()('flarehouse/web/Clipboard') {
  static readonly layerBrowser = Layer.sync(Clipboard, () =>
    Clipboard.of({
      writeText: (text) =>
        Effect.tryPromise(async () => {
          if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
            await navigator.clipboard.writeText(text)
            return true
          }
          return false
        }).pipe(Effect.catch(() => Effect.succeed(false))),
    }),
  )

  static readonly layerMemory = (entries: Array<string> = []) =>
    Layer.sync(Clipboard, () =>
      Clipboard.of({
        writeText: (text) =>
          Effect.sync(() => {
            entries.push(text)
            return true
          }),
      }),
    )
}
