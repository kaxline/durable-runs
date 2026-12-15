import type { RunChange, RunFilter, RunRow, RunStore, StepRow } from '../types'
import { LIVE_STATUSES, matchesFilter, pruneCutoff } from '../types'

/** A prepared statement, as better-sqlite3, `node:sqlite` and `bun:sqlite` all have it. */
export interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint }
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

/** An open, synchronous database handle: better-sqlite3's `Database`, `node:sqlite`'s `DatabaseSync` or `bun:sqlite`'s `Database`. */
export interface SqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): SqliteStatement
}

export type SqliteStoreOptions = {
  /** Starts every table and index name, so the store can share a database with the host's own tables. */
  prefix?: string
}

type RunEntry = { data: string; claim: number }

const LIVE_SQL = LIVE_STATUSES.map((status) => `'${status}'`).join(', ')

/**
 * A store in a SQLite database the host opened. The host owns the handle and its pragmas; the store
 * creates its tables on `open` and never closes the handle. Rows are JSON text with the columns that
 * queries need beside them, a partial unique index does the dedupe, and claims are `UPDATE … WHERE`.
 */
export function sqliteStore(db: SqliteDatabase, options: SqliteStoreOptions = {}): RunStore {
  const prefix = options.prefix ?? 'durable_'
  const runs = `${prefix}runs`
  const steps = `${prefix}steps`
  const blobs = `${prefix}blobs`

  const cache = new Map<string, SqliteStatement>()
  const sql = (text: string): SqliteStatement => {
    let statement = cache.get(text)
    if (!statement) {
      statement = db.prepare(text)
      cache.set(text, statement)
    }
    return statement
  }

  // The body is synchronous, so nothing else in this process runs between BEGIN and COMMIT.
  // IMMEDIATE takes the write lock up front, so another connection can't slip in a write.
  // A read takes a plain BEGIN, so the run and its steps come from one snapshot without the write lock.
  const atomic = <T>(body: () => T, begin = 'BEGIN IMMEDIATE'): T => {
    db.exec(begin)
    try {
      const result = body()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  const parseRun = (entry: RunEntry): RunRow => ({ ...(JSON.parse(entry.data) as RunRow), claim: Number(entry.claim) })
  const getEntry = (runId: string) =>
    (sql(`SELECT data, claim FROM ${runs} WHERE id = ?`).get(runId) as RunEntry | null | undefined) ?? null

  return {
    durable: true,
    open: async () => {
      db.exec(`CREATE TABLE IF NOT EXISTS ${runs} (
        id TEXT PRIMARY KEY, claim INTEGER NOT NULL, kind TEXT NOT NULL, dedupe_key TEXT,
        status TEXT NOT NULL, scope TEXT NOT NULL, data TEXT NOT NULL)`)
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${prefix}runs_live_dedupe ON ${runs} (kind, dedupe_key)
        WHERE dedupe_key IS NOT NULL AND status IN (${LIVE_SQL})`)
      db.exec(`CREATE INDEX IF NOT EXISTS ${prefix}runs_scope_status ON ${runs} (scope, status)`)
      db.exec(`CREATE TABLE IF NOT EXISTS ${steps} (
        run_id TEXT NOT NULL, key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (run_id, key))`)
      db.exec(`CREATE TABLE IF NOT EXISTS ${blobs} (
        run_id TEXT NOT NULL, blob_id TEXT NOT NULL, bytes BLOB NOT NULL, type TEXT NOT NULL,
        created_at INTEGER NOT NULL, PRIMARY KEY (run_id, blob_id))`)
    },

    create: async (run) =>
      atomic(() => {
        const inserted = sql(
          `INSERT OR IGNORE INTO ${runs} (id, claim, kind, dedupe_key, status, scope, data)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(run.id, run.claim, run.kind, run.dedupeKey ?? null, run.status, run.scope, JSON.stringify(run))
        if (Number(inserted.changes) === 1) return run
        const live = sql(
          `SELECT data, claim FROM ${runs} WHERE kind = ? AND dedupe_key = ? AND status IN (${LIVE_SQL})`,
        ).get(run.kind, run.dedupeKey ?? null) as RunEntry | null | undefined
        if (!live) throw new Error(`A run with id ${run.id} already exists`)
        return parseRun(live)
      }),

    claim: async (runId, expected) =>
      Number(sql(`UPDATE ${runs} SET claim = ? WHERE id = ? AND claim = ?`).run(expected + 1, runId, expected).changes) === 1,

    write: async (runId, claim, change: RunChange) =>
      atomic(() => {
        const entry = getEntry(runId)
        if (!entry || Number(entry.claim) !== claim) return false
        if (change.run) {
          const next = { ...parseRun(entry), ...change.run, claim }
          sql(`UPDATE ${runs} SET status = ?, data = ? WHERE id = ?`).run(
            next.status,
            JSON.stringify(next),
            runId,
          )
        }
        if (change.step) {
          sql(`INSERT OR REPLACE INTO ${steps} (run_id, key, data) VALUES (?, ?, ?)`).run(
            runId,
            change.step.key,
            JSON.stringify(change.step),
          )
        }
        return true
      }),

    get: async (runId) =>
      atomic(() => {
        const entry = getEntry(runId)
        if (!entry) return null
        const rows = sql(`SELECT data FROM ${steps} WHERE run_id = ?`).all(runId) as { data: string }[]
        return { run: parseRun(entry), steps: rows.map((row) => JSON.parse(row.data) as StepRow) }
      }, 'BEGIN'),

    list: async (filter: RunFilter) => {
      const where: string[] = []
      const params: unknown[] = []
      if (filter.live !== undefined) where.push(`status ${filter.live ? '' : 'NOT '}IN (${LIVE_SQL})`)
      if (filter.kind !== undefined) {
        where.push('kind = ?')
        params.push(filter.kind)
      }
      if (filter.scope !== undefined) {
        where.push('scope = ?')
        params.push(filter.scope)
      }
      const clause = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''
      // SQL narrows by the indexed columns; the shared rule decides, subjects included.
      const rows = (sql(`SELECT data, claim FROM ${runs}${clause}`).all(...params) as RunEntry[]).map(parseRun)
      return rows.filter((run) => matchesFilter(run, filter))
    },

    putBlob: async (runId, blobId, blob) => {
      const bytes = new Uint8Array(await blob.arrayBuffer())
      sql(`INSERT OR REPLACE INTO ${blobs} (run_id, blob_id, bytes, type, created_at) VALUES (?, ?, ?, ?, ?)`).run(
        runId,
        blobId,
        bytes,
        blob.type,
        Date.now(),
      )
    },

    getBlob: async (runId, blobId) => {
      const row = sql(`SELECT bytes, type FROM ${blobs} WHERE run_id = ? AND blob_id = ?`).get(runId, blobId) as
        | { bytes: Uint8Array; type: string }
        | null
        | undefined
      return row ? new Blob([new Uint8Array(row.bytes)], { type: row.type }) : null
    },

    prune: async (before) => {
      atomic(() => {
        const ended = sql(`SELECT data, claim FROM ${runs} WHERE status NOT IN (${LIVE_SQL})`).all() as RunEntry[]
        for (const run of ended.map(parseRun)) {
          const cutoff = pruneCutoff(run, before)
          if (cutoff === null || run.updatedAt >= cutoff) continue
          sql(`DELETE FROM ${steps} WHERE run_id = ?`).run(run.id)
          sql(`DELETE FROM ${runs} WHERE id = ?`).run(run.id)
        }
        sql(`DELETE FROM ${blobs} WHERE created_at < ? AND run_id NOT IN (SELECT id FROM ${runs})`).run(
          Math.max(before.failed, before.terminal),
        )
      })
    },
  }
}
