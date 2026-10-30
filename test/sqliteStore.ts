import { Database } from 'bun:sqlite'
import type { RunChange, RunFilter, RunRow, RunStore, StepRow } from '../src/types'
import { isLive, LIVE_STATUSES } from '../src/types'

const LIVE_SQL = LIVE_STATUSES.map((status) => `'${status}'`).join(', ')

/**
 * A store on SQLite, for the tests only. It never ships. With memory and IndexedDB alone, both of
 * them key-value, an interface that quietly depended on them would go unnoticed. Rows are text, a
 * partial unique index does the dedupe, and claims are `UPDATE … WHERE`.
 */
export function sqliteStore(path: string): RunStore {
  const db = new Database(path)
  db.run('PRAGMA journal_mode = WAL')
  db.run('PRAGMA busy_timeout = 2000')
  const atomic = <T>(fn: () => T): T => db.transaction(fn).immediate()
  const parseRun = (row: { data: string; claim: number; status: string }): RunRow => ({
    ...(JSON.parse(row.data) as RunRow),
    claim: row.claim,
  })

  return {
    durable: true,
    open: async () => {
      db.run(`CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, claim INTEGER NOT NULL, kind TEXT NOT NULL, dedupe_key TEXT,
        status TEXT NOT NULL, scope TEXT NOT NULL, data TEXT NOT NULL)`)
      db.run(`CREATE UNIQUE INDEX IF NOT EXISTS runs_live_dedupe ON runs (kind, dedupe_key)
        WHERE dedupe_key IS NOT NULL AND status IN (${LIVE_SQL})`)
      db.run(`CREATE TABLE IF NOT EXISTS steps (
        run_id TEXT NOT NULL, key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (run_id, key))`)
      db.run(`CREATE TABLE IF NOT EXISTS blobs (
        run_id TEXT NOT NULL, blob_id TEXT NOT NULL, bytes BLOB NOT NULL, type TEXT NOT NULL,
        created_at INTEGER NOT NULL, PRIMARY KEY (run_id, blob_id))`)
    },
    create: async (run) =>
      atomic(() => {
        const inserted = db
          .query(
            `INSERT OR IGNORE INTO runs (id, claim, kind, dedupe_key, status, scope, data)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(run.id, run.claim, run.kind, run.dedupeKey ?? null, run.status, run.scope, JSON.stringify(run))
        if (inserted.changes === 1) return run
        const live = db
          .query(`SELECT data, claim, status FROM runs WHERE kind = ? AND dedupe_key = ? AND status IN (${LIVE_SQL})`)
          .get(run.kind, run.dedupeKey ?? null) as { data: string; claim: number; status: string }
        return parseRun(live)
      }),
    claim: async (runId, expected) =>
      db.query('UPDATE runs SET claim = ? WHERE id = ? AND claim = ?').run(expected + 1, runId, expected).changes === 1,
    write: async (runId, claim, change: RunChange) =>
      atomic(() => {
        const row = db.query('SELECT data, claim, status FROM runs WHERE id = ? AND claim = ?').get(runId, claim) as
          | { data: string; claim: number; status: string }
          | null
        if (!row) return false
        if (change.run) {
          const next = { ...parseRun(row), ...change.run }
          db.query('UPDATE runs SET status = ?, data = ? WHERE id = ?').run(next.status, JSON.stringify(next), runId)
        }
        if (change.step) {
          db.query('INSERT OR REPLACE INTO steps (run_id, key, data) VALUES (?, ?, ?)').run(
            runId,
            change.step.key,
            JSON.stringify(change.step),
          )
        }
        return true
      }),
    get: async (runId) => {
      const row = db.query('SELECT data, claim, status FROM runs WHERE id = ?').get(runId) as
        | { data: string; claim: number; status: string }
        | null
      if (!row) return null
      const steps = db.query('SELECT data FROM steps WHERE run_id = ?').all(runId) as { data: string }[]
      return { run: parseRun(row), steps: steps.map((step) => JSON.parse(step.data) as StepRow) }
    },
    list: async (filter: RunFilter) => {
      const rows = db.query('SELECT data, claim, status FROM runs').all() as {
        data: string
        claim: number
        status: string
      }[]
      return rows
        .map(parseRun)
        .filter(
          (run) =>
            (filter.live === undefined || isLive(run.status) === filter.live) &&
            (filter.kind === undefined || run.kind === filter.kind) &&
            (filter.scope === undefined || run.scope === filter.scope) &&
            (filter.subject === undefined || run.subjects.includes(filter.subject)),
        )
    },
    putBlob: async (runId, blobId, blob) => {
      const bytes = new Uint8Array(await blob.arrayBuffer())
      db.query('INSERT OR REPLACE INTO blobs (run_id, blob_id, bytes, type, created_at) VALUES (?, ?, ?, ?, ?)').run(
        runId,
        blobId,
        bytes,
        blob.type,
        Date.now(),
      )
    },
    getBlob: async (runId, blobId) => {
      const row = db.query('SELECT bytes, type FROM blobs WHERE run_id = ? AND blob_id = ?').get(runId, blobId) as
        | { bytes: Uint8Array; type: string }
        | null
      return row ? new Blob([new Uint8Array(row.bytes)], { type: row.type }) : null
    },
    prune: async (before) => {
      atomic(() => {
        const runs = db.query('SELECT data, claim, status FROM runs').all() as {
          data: string
          claim: number
          status: string
        }[]
        for (const run of runs.map(parseRun)) {
          if (isLive(run.status)) continue
          const failed = run.status === 'failed' || run.status === 'interrupted'
          if (run.updatedAt >= (failed ? before.failed : before.terminal)) continue
          db.query('DELETE FROM runs WHERE id = ?').run(run.id)
          db.query('DELETE FROM steps WHERE run_id = ?').run(run.id)
        }
        db.query('DELETE FROM blobs WHERE created_at < ? AND run_id NOT IN (SELECT id FROM runs)').run(
          Math.max(before.failed, before.terminal),
        )
      })
    },
    close: () => db.close(),
  }
}
