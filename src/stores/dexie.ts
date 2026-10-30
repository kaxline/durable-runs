import Dexie, { type Table } from 'dexie'
import type { RunFilter, RunRow, RunStore, StepRow } from '../types'
import { isLive, LIVE_STATUSES } from '../types'

type StepEntry = StepRow & { runId: string }
type BlobEntry = { runId: string; blobId: string; bytes: ArrayBuffer; type: string; createdAt: number }

class RunsDb extends Dexie {
  runs!: Table<RunRow, string>
  steps!: Table<StepEntry, [string, string]>
  blobs!: Table<BlobEntry, [string, string]>

  constructor(name: string, options: DexieStoreOptions) {
    super(name, {
      // The default commit can report success before the write reaches disk.
      chromeTransactionDurability: 'strict',
      ...(options.indexedDB ? { indexedDB: options.indexedDB } : {}),
      ...(options.IDBKeyRange ? { IDBKeyRange: options.IDBKeyRange } : {}),
    })
    this.version(1).stores({
      runs: 'id, status, [kind+dedupeKey], *subjects',
      steps: '[runId+key], runId',
      blobs: '[runId+blobId], runId',
    })
  }
}

export type DexieStoreOptions = {
  name?: string
  /** For tests outside a browser. */
  indexedDB?: IDBFactory
  IDBKeyRange?: typeof IDBKeyRange
}

/** IndexedDB, in a database of its own. Bytes are kept as buffers, so no browser's Blob path matters. */
export function dexieStore(options: DexieStoreOptions = {}): RunStore {
  const db = new RunsDb(options.name ?? 'runs', options)
  return {
    durable: true,
    open: async () => {
      await db.open()
    },
    create: (run) =>
      db.transaction('rw', db.runs, async () => {
        if (run.dedupeKey !== undefined) {
          const rows = await db.runs.where({ kind: run.kind, dedupeKey: run.dedupeKey }).toArray()
          const live = rows.find((row) => isLive(row.status))
          if (live) return live
        }
        await db.runs.add(run)
        return run
      }),
    claim: (runId, expected) =>
      db.transaction('rw', db.runs, async () => {
        const run = await db.runs.get(runId)
        if (!run || run.claim !== expected) return false
        await db.runs.put({ ...run, claim: expected + 1 })
        return true
      }),
    write: (runId, claim, change) =>
      db.transaction('rw', db.runs, db.steps, async () => {
        const run = await db.runs.get(runId)
        if (!run || run.claim !== claim) return false
        if (change.run) await db.runs.put({ ...run, ...change.run })
        if (change.step) await db.steps.put({ ...change.step, runId })
        return true
      }),
    get: async (runId) => {
      const run = await db.runs.get(runId)
      if (!run) return null
      const entries = await db.steps.where('runId').equals(runId).toArray()
      return { run, steps: entries.map(({ runId: _runId, ...step }) => step) }
    },
    list: async (filter: RunFilter) => {
      const collection =
        filter.subject !== undefined
          ? db.runs.where('subjects').equals(filter.subject)
          : filter.live
            ? db.runs.where('status').anyOf([...LIVE_STATUSES])
            : db.runs.toCollection()
      return collection
        .filter(
          (run) =>
            (filter.live === undefined || isLive(run.status) === filter.live) &&
            (filter.kind === undefined || run.kind === filter.kind) &&
            (filter.scope === undefined || run.scope === filter.scope),
        )
        .toArray()
    },
    putBlob: async (runId, blobId, blob) => {
      const bytes = await blob.arrayBuffer()
      await db.blobs.put({ runId, blobId, bytes, type: blob.type, createdAt: Date.now() })
    },
    getBlob: async (runId, blobId) => {
      const entry = await db.blobs.get([runId, blobId])
      return entry ? new Blob([entry.bytes], { type: entry.type }) : null
    },
    prune: (before) =>
      db.transaction('rw', db.runs, db.steps, db.blobs, async () => {
        const rows = await db.runs.toArray()
        const gone = rows
          .filter((run) => {
            if (isLive(run.status)) return false
            const failed = run.status === 'failed' || run.status === 'interrupted'
            return run.updatedAt < (failed ? before.failed : before.terminal)
          })
          .map((run) => run.id)
        await db.runs.bulkDelete(gone)
        await db.steps.where('runId').anyOf(gone).delete()
        const kept = new Set(rows.map((run) => run.id).filter((id) => !gone.includes(id)))
        const cutoff = Math.max(before.failed, before.terminal)
        await db.blobs.filter((blob) => !kept.has(blob.runId) && blob.createdAt < cutoff).delete()
      }),
    close: () => db.close(),
  }
}
