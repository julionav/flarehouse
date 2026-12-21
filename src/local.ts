import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setup } from '../scripts/setup'
import { sqliteStore } from './storage/sqlite'
import { createServer } from './server'
import { routes } from './routes'
import { defaultUploadBytes, defaultUnpackedBytes, uploadBudget, unpackedBudget } from './core/limits'

export function startLocal(
  dbFile: string,
  ownerKey: string,
  port = 0,
  uploadLimit = defaultUploadBytes,
  unpackedLimit = defaultUnpackedBytes,
) {
  const db = sqliteStore(dbFile)
  const app = createServer(db.store)
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    maxRequestBodySize: Math.max(uploadLimit, 16 * 1024 * 1024),
    async fetch(request, listener) {
      const origin = 'http://127.0.0.1:' + listener.port
      if (request.headers.get('host') !== new URL(origin).host)
        return new Response('Invalid host', { status: 403 })
      return app.fetch(request, {
        ...routes,
        ownerKey,
        uploadLimit,
        unpackedLimit,
        origin,
        async asset(path) {
          const file = Bun.file(join('dist', path))
          return (await file.exists())
            ? new Response(file)
            : new Response('Build the web assets first', { status: 404 })
        },
      })
    },
  })
  return {
    url: 'http://127.0.0.1:' + server.port,
    async close() {
      await server.stop(true)
      await app.dispose()
      db.close()
    },
  }
}

if (import.meta.main) {
  const dir = process.env.FLAREHOUSE_DATA_DIR || '.flarehouse'
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const key = process.env.FLAREHOUSE_OWNER_TOKEN || (await Bun.file(await setup(dir)).text()).trim()
  const server = startLocal(
    join(dir, 'registry.sqlite'),
    key,
    Number(process.env.PORT || 8787),
    uploadBudget(process.env.FLAREHOUSE_MAX_UPLOAD_BYTES),
    unpackedBudget(process.env.FLAREHOUSE_MAX_UNPACKED_BYTES),
  )
  process.stdout.write('Flarehouse is listening at ' + server.url + ' — open /app/ to sign in.\n')
}
