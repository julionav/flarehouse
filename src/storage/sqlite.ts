import { chmodSync, existsSync } from 'node:fs'
import { Database } from 'bun:sqlite'
import type { Store } from './store'

function tightenFile(path: string) {
  if (existsSync(path)) chmodSync(path, 0o600)
}

// The local backend deliberately uses the same atomic contract as the R2 binding.
export function sqliteStore(file: string) {
  const db = new Database(file, { create: true, strict: true })
  if (file !== ':memory:') tightenFile(file)
  db.exec(`PRAGMA busy_timeout = 5000;
           PRAGMA journal_mode = WAL;
           PRAGMA temp_store = FILE;
           CREATE TEMP TABLE staging (key TEXT PRIMARY KEY, etag TEXT NOT NULL, data BLOB NOT NULL) WITHOUT ROWID;
           CREATE TABLE IF NOT EXISTS objects (key TEXT PRIMARY KEY, etag TEXT NOT NULL, data BLOB NOT NULL) WITHOUT ROWID;
           CREATE INDEX IF NOT EXISTS package_revisions ON objects(key,etag)
              WHERE key >= 'packages/' AND key < 'packages0';`)
  if (file !== ':memory:') {
    tightenFile(file + '-wal')
    tightenFile(file + '-shm')
  }
  // Request-only blocks need no WAL durability. Persistent OCI resume parts
  // remain in the main table and survive restarts.
  const scratch = (key: string) => key.startsWith('uploads/staging/')
  const stage = db.query('INSERT OR IGNORE INTO staging(etag,data,key) VALUES(?,?,?)')
  const pending = db.query<{ etag: string; data: Uint8Array<ArrayBuffer> }, [number, number, number, string]>(
    'SELECT etag, CASE WHEN ? THEN substr(data,?,?) ELSE data END AS data FROM staging WHERE key = ?',
  )
  const clear = db.query('DELETE FROM staging WHERE key=?')
  const get = db.query<{ etag: string; data: Uint8Array<ArrayBuffer> }, [string]>(
    'SELECT etag, data FROM objects WHERE key = ?',
  )
  // In a WITHOUT ROWID table even reading the etag column can visit overflow
  // pages for a multi-megabyte value. Use a covering index for package revisions.
  const revision = db.query<{ etag: string }, [string]>(
    "SELECT etag FROM objects INDEXED BY package_revisions WHERE key=? AND key >= 'packages/' AND key < 'packages0'",
  )
  const getRange = db.query<{ etag: string; data: Uint8Array<ArrayBuffer> }, [number, number, string]>(
    'SELECT etag, substr(data, ?, ?) AS data FROM objects WHERE key = ?',
  )
  const create = db.query('INSERT OR IGNORE INTO objects(etag,data,key) VALUES(?,?,?)')
  const update = db.query('UPDATE objects SET etag = ?, data = ? WHERE key = ? AND etag = ?')
  const remove = db.query('DELETE FROM objects WHERE key = ?')
  const discard = db.transaction((keys: string[]) => {
    for (const key of keys) (scratch(key) ? clear : remove).run(key)
  })
  const keys = db.query<{ key: string }, [string, string]>(
    'SELECT key FROM objects WHERE key >= ? AND key < ? ORDER BY key',
  )
  const scan = db.query<
    { key: string; etag: string; size: number; inline: string | null },
    [string, string, string]
  >(`SELECT key, etag, length(data) AS size,
    CASE WHEN length(data)<=4096 THEN CAST(data AS TEXT) END AS inline
    FROM objects WHERE key >= ? AND key < ? AND key > ? ORDER BY key LIMIT 128`)
  const store: Store = {
    async get(key, range) {
      const item = scratch(key)
        ? pending.get(range ? 1 : 0, (range?.offset ?? 0) + 1, range?.length ?? 0, key)
        : range
          ? getRange.get(range.offset + 1, range.length, key)
          : get.get(key)
      return item ? { etag: item.etag, body: new Response(item.data) } : null
    },
    async getIfChanged(key, etag) {
      if (key.startsWith('packages/')) {
        const current = revision.get(key)
        if (!current) return null
        if (current.etag === etag) return 'unchanged'
      }
      // The current row may have advanced again since the index lookup. Get
      // the body and its own matching revision together in one snapshot.
      const row = get.get(key)
      return row ? { etag: row.etag, body: new Response(row.data) } : null
    },
    async put(key, data, expected) {
      const value = typeof data === 'string' ? new TextEncoder().encode(data) : data
      const etag = crypto.randomUUID()
      if (scratch(key)) return expected === null && stage.run(etag, value, key).changes === 1
      return (
        (expected === null ? create.run(etag, value, key) : update.run(etag, value, key, expected))
          .changes === 1
      )
    },
    async deleteMany(keys) {
      discard(keys)
    },
    async delete(key) {
      const statement = scratch(key) ? clear : remove
      statement.run(key)
    },
    async *entries(prefix, after = '') {
      while (true) {
        const page = scan.all(prefix, prefix + '\uffff', after)
        for (const row of page) {
          after = row.key
          yield { key: row.key, etag: row.etag, size: row.size, inline: row.inline ?? undefined }
        }
        if (page.length < 128) break
      }
    },
    async keys(prefix) {
      return keys.all(prefix, prefix + '\uffff').map((row) => row.key)
    },
  }
  return { store, close: () => db.close() }
}
