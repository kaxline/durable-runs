import type { RunRow, RunStore, StepRow } from '../types'

/** Two handles on one backend, as two tabs would have. Both are open. */
export type StorePair = { a: RunStore; b: RunStore }
export type StoreCheck = { name: string; run: (stores: StorePair) => Promise<void> }

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function runRow(overrides: Partial<RunRow> = {}): RunRow {
  return {
    format: 1,
    id: crypto.randomUUID(),
    kind: 'kind',
    version: 1,
    status: 'pending',
    claim: 0,
    scope: 'scope',
    subjects: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

const stepRow = (overrides: Partial<StepRow> = {}): StepRow => ({
  key: 'step',
  status: 'started',
  attempt: 1,
  checkpoints: [],
  startedAt: 1000,
  ...overrides,
})

/**
 * The promises a store must keep, as checks with no test framework attached, so a store in another
 * package can run them. All-or-nothing `write` can't be observed from outside; the refused-write
 * check is its nearest evidence, and each store's own review has to cover the rest.
 */
export const storeContract: StoreCheck[] = [
  {
    name: 'a row reads back the same from another handle',
    run: async ({ a, b }) => {
      const run = runRow({ input: { nested: [1, 'two', null] }, subjects: ['seed'] })
      await a.create(run)
      const found = await b.get(run.id)
      assert(found, 'the row is visible to the other handle')
      assert(JSON.stringify(found.run.input) === JSON.stringify(run.input), 'input survives')
      assert(found.steps.length === 0, 'a new run has no steps')
    },
  },
  {
    name: 'create dedupes among live runs and not against ended ones',
    run: async ({ a, b }) => {
      const first = runRow({ dedupeKey: 'clip' })
      await a.create(first)
      const second = await b.create(runRow({ dedupeKey: 'clip' }))
      assert(second.id === first.id, 'a second live run returns the first')
      const other = runRow({ dedupeKey: 'clip', kind: 'other' })
      assert((await a.create(other)).id === other.id, 'dedupe is per kind')

      await a.claim(first.id, 0)
      await a.write(first.id, 1, { run: { status: 'completed' } })
      const third = runRow({ dedupeKey: 'clip' })
      assert((await b.create(third)).id === third.id, 'an ended run doesn’t block a new one')
    },
  },
  {
    name: 'claim is a compare-and-set: of two racing callers exactly one wins',
    run: async ({ a, b }) => {
      const run = runRow()
      await a.create(run)
      const results = await Promise.all([a.claim(run.id, 0), b.claim(run.id, 0)])
      assert(results.filter(Boolean).length === 1, 'exactly one claim wins')
      assert((await a.get(run.id))?.run.claim === 1, 'claim moved once')
      assert((await a.claim(crypto.randomUUID(), 0)) === false, 'a missing run can’t be claimed')
    },
  },
  {
    name: 'write commits run and step together and is visible to the other handle',
    run: async ({ a, b }) => {
      const run = runRow()
      await a.create(run)
      await a.claim(run.id, 0)
      const written = await a.write(run.id, 1, {
        run: { status: 'running', currentStep: { key: 'step', attempt: 1, startedAt: 1000 } },
        step: stepRow(),
      })
      assert(written, 'write succeeds under the current claim')
      const found = await b.get(run.id)
      assert(found?.run.status === 'running', 'run changed')
      assert(found?.steps[0]?.key === 'step', 'step changed')
      await b.write(run.id, 1, { step: stepRow({ status: 'completed', result: 7 }) })
      const updated = await a.get(run.id)
      assert(updated?.steps.length === 1, 'a step key has one row')
      assert(updated?.steps[0]?.result === 7, 'a later write replaces it')
    },
  },
  {
    name: 'a write under a stale claim is refused and changes nothing',
    run: async ({ a, b }) => {
      const run = runRow()
      await a.create(run)
      await a.claim(run.id, 0)
      await b.claim(run.id, 1)
      const written = await a.write(run.id, 1, { run: { status: 'failed' }, step: stepRow() })
      assert(written === false, 'the stale write is refused')
      const found = await a.get(run.id)
      assert(found?.run.status === 'pending', 'run is unchanged')
      assert(found?.steps.length === 0, 'step is unchanged')
    },
  },
  {
    name: 'list filters by live, kind, scope and subject',
    run: async ({ a, b }) => {
      const scope = crypto.randomUUID()
      const live = runRow({ scope, subjects: ['one', 'two'] })
      const ended = runRow({ scope, kind: 'other', status: 'completed' })
      const elsewhere = runRow({ scope: crypto.randomUUID() })
      for (const run of [live, ended, elsewhere]) await a.create(run)
      const ids = (rows: RunRow[]) => rows.map((run) => run.id).sort()
      assert((await b.list({ scope })).length === 2, 'scope')
      assert(ids(await b.list({ scope, live: true }))[0] === live.id, 'live')
      assert(ids(await b.list({ scope, live: false }))[0] === ended.id, 'not live')
      assert((await b.list({ scope, kind: 'other' })).length === 1, 'kind')
      assert((await b.list({ scope, subject: 'two' }))[0]?.id === live.id, 'subject')
      assert((await b.list({ scope, subject: 'three' })).length === 0, 'unknown subject')
    },
  },
  {
    name: 'a blob keeps its bytes and type',
    run: async ({ a, b }) => {
      const run = runRow()
      await a.create(run)
      await a.putBlob(run.id, 'blob', new Blob(['bytes'], { type: 'image/png' }))
      const blob = await b.getBlob(run.id, 'blob')
      assert(blob, 'the blob is there')
      assert((await blob.text()) === 'bytes', 'bytes survive')
      assert(blob.type === 'image/png', 'type survives')
      assert((await b.getBlob(run.id, 'missing')) === null, 'a missing blob is null')
    },
  },
  {
    name: 'prune removes ended runs by age, failed and interrupted ones by the failed cutoff, and never live ones',
    run: async ({ a, b }) => {
      const old = runRow({ status: 'completed', updatedAt: 10 })
      const stopped = runRow({ status: 'stopped', updatedAt: 10 })
      const recent = runRow({ status: 'completed', updatedAt: 500 })
      const failed = runRow({ status: 'failed', updatedAt: 10 })
      const interrupted = runRow({ status: 'interrupted', updatedAt: 10 })
      const oldFailed = runRow({ status: 'failed', updatedAt: 2 })
      const oldInterrupted = runRow({ status: 'interrupted', updatedAt: 2 })
      const waiting = runRow({ status: 'waiting', updatedAt: 1 })
      const runs = [old, stopped, recent, failed, interrupted, oldFailed, oldInterrupted, waiting]
      for (const run of runs) await a.create(run)
      await a.write(old.id, 0, { step: stepRow() })
      await a.prune({ terminal: 100, failed: 5 })
      const gone = async (run: RunRow) => (await b.get(run.id)) === null
      assert(await gone(old), 'a completed run older than the terminal cutoff goes, with its steps')
      assert(await gone(stopped), 'a stopped run uses the terminal cutoff')
      assert(!(await gone(recent)), 'a run newer than the terminal cutoff stays')
      assert(!(await gone(failed)), 'a failed run uses the failed cutoff, not the terminal one')
      assert(!(await gone(interrupted)), 'an interrupted run uses the failed cutoff, not the terminal one')
      assert(await gone(oldFailed), 'a failed run older than the failed cutoff goes')
      assert(await gone(oldInterrupted), 'an interrupted run older than the failed cutoff goes')
      assert(!(await gone(waiting)), 'a waiting run is never pruned')
      const recreated = runRow({ id: old.id })
      await a.create(recreated)
      assert((await b.get(old.id))?.steps.length === 0, 'the pruned run’s steps went with it')
    },
  },
  {
    name: 'prune removes a pruned run’s blobs and keeps a live run’s',
    run: async ({ a, b }) => {
      const ended = runRow({ status: 'completed' })
      const waiting = runRow({ status: 'waiting' })
      for (const run of [ended, waiting]) {
        await a.create(run)
        await a.putBlob(run.id, 'blob', new Blob(['bytes']))
      }
      // Stores date blobs by the real clock, so the cutoff has to be past it.
      await a.prune({ terminal: Date.now() + 1000, failed: Date.now() + 1000 })
      assert((await b.getBlob(ended.id, 'blob')) === null, 'a pruned run’s blob goes')
      assert((await b.getBlob(waiting.id, 'blob')) !== null, 'a live run’s blob stays, however old')
    },
  },
  {
    name: 'prune removes blobs no run names, once older than the cutoff',
    run: async ({ a, b }) => {
      const orphan = crypto.randomUUID()
      await a.putBlob(orphan, 'blob', new Blob(['bytes']))
      await a.prune({ terminal: 0, failed: 0 })
      assert((await b.getBlob(orphan, 'blob')) !== null, 'a new orphan stays: its row may be on the way')
      await a.prune({ terminal: Date.now() + 1000, failed: Date.now() + 1000 })
      assert((await b.getBlob(orphan, 'blob')) === null, 'an old orphan goes')
    },
  },
]
