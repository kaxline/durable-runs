import type { RunChange, RunFilter, RunRow, RunStore, StepRow } from '../types'
import { isLive } from '../types'

const FAILED_STATUSES = ['failed', 'interrupted']

const copy = <T>(value: T): T => structuredClone(value)

/** Not durable: for tests, and the fallback when the host's store can't open. */
export function memoryStore(): RunStore {
  const runs = new Map<string, RunRow>()
  const steps = new Map<string, Map<string, StepRow>>()
  const blobs = new Map<string, { blob: Blob; createdAt: number }>()
  const blobKey = (runId: string, blobId: string) => `${runId}\u0000${blobId}`

  return {
    durable: false,
    open: async () => {},
    create: async (run) => {
      if (run.dedupeKey !== undefined) {
        for (const row of runs.values()) {
          if (row.kind === run.kind && row.dedupeKey === run.dedupeKey && isLive(row.status)) return copy(row)
        }
      }
      runs.set(run.id, copy(run))
      return copy(run)
    },
    claim: async (runId, expected) => {
      const run = runs.get(runId)
      if (!run || run.claim !== expected) return false
      run.claim = expected + 1
      return true
    },
    write: async (runId, claim, change: RunChange) => {
      const run = runs.get(runId)
      if (!run || run.claim !== claim) return false
      if (change.run) Object.assign(run, copy(change.run))
      if (change.step) {
        const journal = steps.get(runId) ?? new Map<string, StepRow>()
        journal.set(change.step.key, copy(change.step))
        steps.set(runId, journal)
      }
      return true
    },
    get: async (runId) => {
      const run = runs.get(runId)
      if (!run) return null
      return { run: copy(run), steps: copy([...(steps.get(runId)?.values() ?? [])]) }
    },
    list: async (filter: RunFilter) =>
      copy(
        [...runs.values()].filter(
          (run) =>
            (filter.live === undefined || isLive(run.status) === filter.live) &&
            (filter.kind === undefined || run.kind === filter.kind) &&
            (filter.scope === undefined || run.scope === filter.scope) &&
            (filter.subject === undefined || run.subjects.includes(filter.subject)),
        ),
      ),
    putBlob: async (runId, blobId, blob) => {
      blobs.set(blobKey(runId, blobId), { blob, createdAt: Date.now() })
    },
    getBlob: async (runId, blobId) => blobs.get(blobKey(runId, blobId))?.blob ?? null,
    prune: async (before) => {
      for (const run of [...runs.values()]) {
        if (isLive(run.status)) continue
        const cutoff = FAILED_STATUSES.includes(run.status) ? before.failed : before.terminal
        if (run.updatedAt >= cutoff) continue
        runs.delete(run.id)
        steps.delete(run.id)
      }
      for (const [key, entry] of [...blobs]) {
        const runId = key.split('\u0000')[0]!
        if (!runs.has(runId) && entry.createdAt < Math.max(before.failed, before.terminal)) blobs.delete(key)
      }
    },
  }
}
