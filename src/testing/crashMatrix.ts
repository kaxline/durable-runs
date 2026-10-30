import { createRuns } from '../engine'
import { createLockTable } from '../locks'
import { memoryStore } from '../stores/memory'
import type { RunChange, RunDefinition, RunRow, RunStore, StepRow } from '../types'

/** What the world saw. A run's fakes write here, and it survives the simulated crash. */
export class EffectLedger {
  private entries: Array<{ step: string; key: string }> = []

  /** Records that `step`'s effect happened, under its idempotency key. */
  hit(step: string, key: string): void {
    this.entries.push({ step, key })
  }

  happened(step: string): boolean {
    return this.count(step) > 0
  }

  count(step: string): number {
    return this.entries.filter((entry) => entry.step === step).length
  }

  keys(step: string): string[] {
    return this.entries.filter((entry) => entry.step === step).map((entry) => entry.key)
  }

  steps(): string[] {
    return [...new Set(this.entries.map((entry) => entry.step))]
  }
}

class SimulatedCrash extends Error {
  override name = 'SimulatedCrash'
}

/** Passes through to `inner` until the chosen write, then dies, as a tab does: nothing else lands. */
function crashingStore(inner: RunStore, crashAt: { write: number; phase: 'before' | 'after' } | null) {
  let writes = 0
  let dead = false
  const log: RunChange[] = []
  const guard = () => {
    if (dead) throw new SimulatedCrash()
  }
  const guarded = <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      guard()
      return call(...args)
    }
  const store: RunStore = {
    durable: true,
    open: guarded(() => inner.open()),
    create: guarded((run: RunRow) => inner.create(run)),
    claim: guarded((id: string, expected: number) => inner.claim(id, expected)),
    write: async (id, claim, change) => {
      guard()
      const index = writes
      writes += 1
      log.push(change)
      if (crashAt?.write === index && crashAt.phase === 'before') {
        dead = true
        throw new SimulatedCrash()
      }
      const written = await inner.write(id, claim, change)
      if (crashAt?.write === index && crashAt.phase === 'after') {
        dead = true
        throw new SimulatedCrash()
      }
      return written
    },
    get: guarded((id: string) => inner.get(id)),
    list: guarded((filter: Parameters<RunStore['list']>[0]) => inner.list(filter)),
    putBlob: guarded((id: string, blobId: string, blob: Blob) => inner.putBlob(id, blobId, blob)),
    getBlob: guarded((id: string, blobId: string) => inner.getBlob(id, blobId)),
    prune: guarded((before: { terminal: number; failed: number }) => inner.prune(before)),
  }
  return { store, log: () => log, crashed: () => dead }
}

export type CrashCase = { write: number; phase: 'before' | 'after'; label: string }

export type CrashEnd = { run: RunRow; steps: StepRow[]; output: unknown; ledger: EffectLedger }

export type CrashMatrixOptions<I> = {
  /** Built afresh per case, around that case's ledger. */
  definition: (ledger: EffectLedger) => RunDefinition<I>
  input: I
  resources?: Record<string, () => unknown>
  /** Steps whose effect must land once whatever the crash. */
  exactlyOnce?: string[]
  redactKeys?: string[]
  makeStore?: () => RunStore | Promise<RunStore>
  /** Allows an end other than the clean one: a `'stop'` step's `interrupted`, or a `waiting` answer. */
  acceptEnd?: (end: CrashEnd, crash: CrashCase) => boolean
}

function labelFor(change: RunChange): string {
  if (change.step) {
    const checkpointed = change.step.status === 'started' && change.step.checkpoints.length > 0
    return `${change.step.key}:${checkpointed ? 'checkpoint' : change.step.status}`
  }
  return `run:${change.run?.status ?? 'update'}`
}

async function play<I>(
  options: CrashMatrixOptions<I>,
  crashAt: CrashCase | null,
): Promise<CrashEnd & { log: RunChange[] }> {
  const ledger = new EffectLedger()
  const definition = options.definition(ledger)
  const inner = await (options.makeStore ?? memoryStore)()
  const locks = createLockTable()
  const engineOptions = {
    definitions: [definition],
    resources: options.resources,
    redactKeys: options.redactKeys,
    bus: null,
    writeRetryMs: { default: [], completed: [] },
  }

  const crashing = crashingStore(inner, crashAt)
  const first = createRuns({ ...engineOptions, store: crashing.store, locks: locks.locksFor('first') })
  await first.ready
  const { id } = await first.start(definition.kind, options.input)
  await first.settled()
  first.close()
  locks.kill('first')

  if (crashing.crashed()) {
    const second = createRuns({ ...engineOptions, store: inner, locks: locks.locksFor('second') })
    await second.settled()
    second.close()
  }

  const found = await inner.get(id)
  if (!found) throw new Error('The run is gone')
  const observer = createRuns({ ...engineOptions, definitions: [], store: inner, locks: locks.locksFor('observer') })
  const output = await observer.output(id)
  observer.close()
  return { ...found, output, ledger, log: crashing.log() }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/**
 * Crashes the run before and after every journal write, resumes on a new engine over the same store,
 * and throws on the first case that doesn't end as an uninterrupted run does. That one is played
 * first, to list the writes. Returns the cases it played.
 */
export async function crashMatrix<I>(options: CrashMatrixOptions<I>): Promise<CrashCase[]> {
  const clean = await play(options, null)
  const cases = clean.log.flatMap((change, write): CrashCase[] =>
    (['before', 'after'] as const).map((phase) => ({ write, phase, label: `${phase} ${labelFor(change)}` })),
  )

  for (const crash of cases) {
    const end = await play(options, crash)
    const fail = (why: string) => new Error(`Crash ${crash.label} (write ${crash.write}): ${why}`)

    const accepted = options.acceptEnd?.(end, crash) ?? false
    if (!accepted) {
      if (end.run.status !== clean.run.status) {
        throw fail(`ended ${end.run.status} (${end.run.waitingFor ?? ''}), not ${clean.run.status}`)
      }
      if (!same(end.output, clean.output)) throw fail('ended with a different output')
    }
    for (const step of options.exactlyOnce ?? []) {
      if (end.ledger.count(step) > 1) throw fail(`${step} landed ${end.ledger.count(step)} times`)
    }
    for (const step of end.ledger.steps()) {
      if (new Set(end.ledger.keys(step)).size > 1) throw fail(`${step} changed its idempotency key`)
    }
    const journal = JSON.stringify([end.run, end.steps])
    for (const key of options.redactKeys ?? []) {
      if (journal.includes(`"${key}"`)) throw fail(`the journal holds the redacted key ${key}`)
    }
  }
  return cases
}
