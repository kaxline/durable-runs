import { decodeValue, encodeValue } from './encoding'
import { createLockTable, webLocks } from './locks'
import { memoryStore } from './stores/memory'
import type {
  Encoded,
  ErrorRow,
  Held,
  OnResume,
  PlanEntry,
  RunBus,
  RunBusMessage,
  RunChange,
  RunContext,
  RunDefinition,
  RunEvent,
  RunFilter,
  RunLocks,
  RunRow,
  RunStatus,
  RunStore,
  RunView,
  StartOptions,
  StepOptions,
  StepRow,
  StepScope,
  StepSummary,
} from './types'
import { isLive, WAITING_FOR_ANSWER, WAITING_FOR_LOCKS } from './types'

const DAY_MS = 24 * 60 * 60 * 1000
const COMPLETED_KEEP_MS = DAY_MS
const FAILED_KEEP_MS = 7 * DAY_MS
const PRUNE_EVERY_MS = 60 * 60 * 1000
/** Losing a `completed` write means the body runs again, so that one retries for longer. */
const WRITE_RETRY_MS = [50]
const COMPLETED_WRITE_RETRY_MS = [50, 250, 1000, 4000]
const PLAN_TIMEOUT_MS = 1000

export type CreateRunsOptions = {
  store: RunStore
  definitions: RunDefinition[]
  /**
   * Each returns the resource, or null when there isn't one yet. Never journaled. A key may not be
   * `WAITING_FOR_ANSWER` or `WAITING_FOR_LOCKS`.
   */
  resources?: Record<string, () => unknown>
  /** Runs outside the current scope are left alone. */
  scope?: () => string
  redactKeys?: string[]
  onEvent?: (event: RunEvent) => void
  /** Part of lock and channel names. */
  namespace?: string
  locks?: RunLocks
  /** `null` for no cross-tab nudges. */
  bus?: RunBus | null
  now?: () => number
  writeRetryMs?: { default: number[]; completed: number[] }
  /** How long a definition's `plan` may take before it counts as `plan.failed`. Default 1000. */
  planTimeoutMs?: number
}

export function defineRun<I, O>(definition: RunDefinition<I, O>): RunDefinition<I, O> {
  return definition
}

function broadcastBus(name: string): RunBus | null {
  if (typeof BroadcastChannel === 'undefined') return null
  const channel = new BroadcastChannel(name)
  // Node's channel keeps the process alive until closed; unref'd, it still delivers.
  ;(channel as { unref?: () => void }).unref?.()
  return {
    post: (message) => channel.postMessage(message),
    subscribe: (listener) => {
      const handler = (event: MessageEvent<RunBusMessage>) => listener(event.data)
      channel.addEventListener('message', handler)
      return () => channel.removeEventListener('message', handler)
    },
    close: () => channel.close(),
  }
}

/** Thrown through the run's function to end an execution; `Execution.halt` says why. */
class Halt extends Error {}

type HaltReason =
  /** The row already says what happened: `waiting` or `interrupted`. */
  | { kind: 'recorded' }
  /** Another claim took the run. This execution ends without touching it. */
  | { kind: 'stale' }
  | { kind: 'stopped' }
  | { kind: 'step-failed'; step: string; error: ErrorRow }
  | { kind: 'store'; error: unknown }

type Execution = {
  runId: string
  claim: number
  /** The run as this execution last wrote it, for a view before a refresh lists the run. */
  row: RunRow
  definition: RunDefinition
  /** The input, decoded once per execution, boxed so an `undefined` input still counts. */
  input?: { value: unknown }
  /** The completed steps' results, for `plan`; built on first use. */
  results?: Map<string, unknown>
  /** Keys already reported as `step.unplanned` in this execution. */
  unplanned: Set<string>
  abort: AbortController
  steps: Map<string, StepRow>
  seen: Set<string>
  /** The last `report` of the step in flight, boxed so `report(undefined)` still counts. */
  progress?: { detail: unknown }
  halt?: HaltReason
  done: Promise<void>
}

function summarize(step: StepRow): StepSummary {
  const { key, status, attempt, startedAt, finishedAt, error } = step
  return {
    key,
    status,
    attempt,
    startedAt,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    ...(error ? { error } : {}),
  }
}

function summaries(steps: Iterable<StepRow>): StepSummary[] {
  return [...steps].map(summarize).sort((a, b) => a.startedAt - b.startedAt)
}

function errorRow(err: unknown): ErrorRow {
  if (err instanceof Error) return { name: err.name, message: err.message }
  return { name: 'Error', message: String(err) }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/**
 * Runs `fn` one at a time. A call while one is in flight marks it to run once more when that one
 * ends, unless `closed` says the engine has closed, and returns the one in flight.
 */
function coalesced(fn: () => Promise<void>, closed: () => boolean) {
  let running: Promise<void> | null = null
  let again = false
  const run = (): Promise<void> => {
    if (running) {
      again = true
      return running
    }
    running = fn().finally(() => {
      running = null
      if (again && !closed()) {
        again = false
        void run()
      }
    })
    return running
  }
  return {
    run,
    get running() {
      return running
    },
  }
}

export function createRuns(options: CreateRunsOptions) {
  return new Runs(options)
}

export class Runs {
  private store: RunStore
  private definitions = new Map<string, RunDefinition>()
  private resources: Record<string, () => unknown>
  private scope: () => string
  private redact: ReadonlySet<string>
  private emit: (event: RunEvent) => void
  private namespace: string
  private locks: RunLocks
  private bus: RunBus | null
  private now: () => number
  private retryMs: { default: number[]; completed: number[] }
  private planTimeoutMs: number

  private executions = new Map<string, Execution>()
  private starting = new Map<string, Promise<void>>()
  private waiters = new Map<string, AbortController>()
  private listeners = new Set<() => void>()
  /** `wait`'s checks, which read the store, so they hear refreshes and not reports. */
  private refreshListeners = new Set<() => void>()
  private views: RunView[] = []
  private sweeps = coalesced(
    () => this.sweepOnce().catch((error) => this.emit({ type: 'restore.failed', error })),
    () => this.closed,
  )
  private refreshes = coalesced(
    () =>
      this.store
        .list({ scope: this.scope() })
        .then((rows) => this.toViews(rows))
        .then((views) => {
          // Steps and progress of this host's runs may have moved during the read.
          this.views = this.withMissingExecutions(this.withExecutions(views))
        })
        .catch((error) => this.emit({ type: 'restore.failed', error }))
        // Even after a failed read: `wait` reads the run itself, and the snapshot is unchanged.
        .finally(() => {
          for (const listener of this.refreshListeners) listener()
          this.notify()
        }),
    () => this.closed,
  )
  private lastPrune = 0
  private closed = false
  private unsubscribeBus: (() => void) | undefined
  private removeVisibility: (() => void) | undefined

  /** Resolves once the store is open and the first sweep has run. It never rejects. */
  readonly ready: Promise<void>

  constructor(options: CreateRunsOptions) {
    this.store = options.store
    for (const definition of options.definitions) this.definitions.set(definition.kind, definition)
    this.resources = options.resources ?? {}
    for (const reserved of [WAITING_FOR_ANSWER, WAITING_FOR_LOCKS]) {
      if (Object.hasOwn(this.resources, reserved)) {
        throw new Error(`A resource can't be named ${reserved}: waitingFor uses it for a run parked by the engine`)
      }
    }
    this.scope = options.scope ?? (() => '')
    this.redact = new Set(options.redactKeys ?? [])
    this.emit = (event) => {
      try {
        options.onEvent?.(event)
      } catch {
        /* A reporter's failure isn't the run's */
      }
    }
    this.namespace = options.namespace ?? 'default'
    this.now = options.now ?? Date.now
    this.retryMs = options.writeRetryMs ?? { default: WRITE_RETRY_MS, completed: COMPLETED_WRITE_RETRY_MS }
    this.planTimeoutMs = options.planTimeoutMs ?? PLAN_TIMEOUT_MS

    const manager = typeof navigator !== 'undefined' ? navigator.locks : undefined
    this.locks =
      options.locks ?? (manager ? webLocks(manager) : createLockTable({ exclusive: false }).locksFor('tab'))
    if (!this.locks.exclusive) this.emit({ type: 'locks.unavailable' })

    this.bus = options.bus === undefined ? broadcastBus(`runs:${this.namespace}`) : options.bus
    this.unsubscribeBus = this.bus?.subscribe((message) => this.onBus(message))

    if (typeof document !== 'undefined') {
      const onVisible = () => {
        if (document.visibilityState === 'visible') void this.sweep()
      }
      document.addEventListener('visibilitychange', onVisible)
      this.removeVisibility = () => document.removeEventListener('visibilitychange', onVisible)
    }

    this.ready = this.start_()
  }

  private async start_(): Promise<void> {
    try {
      await this.store.open()
      if (!this.store.durable) this.emit({ type: 'store.unavailable' })
    } catch (error) {
      this.emit({ type: 'store.unavailable', error })
      this.store = memoryStore()
    }
    await this.sweep()
  }

  /* ---------------------------------------------------------------- the host API */

  async start(kind: string, input: unknown, options: StartOptions = {}): Promise<RunRow> {
    await this.ready
    const definition = this.definitions.get(kind)
    if (!definition) throw new Error(`No run kind ${kind}`)
    const id = crypto.randomUUID()
    const now = this.now()
    const row: RunRow = {
      format: 1,
      id,
      kind,
      version: definition.version,
      status: 'pending',
      claim: 0,
      scope: this.scope(),
      subjects: options.subjects ?? [],
      ...(options.dedupeKey !== undefined ? { dedupeKey: options.dedupeKey } : {}),
      input: await this.encode(id, input),
      createdAt: now,
      updatedAt: now,
    }
    const created = await this.store.create(row)
    this.changed()
    if (created.id === id) this.launch(id, {})
    return created
  }

  /** The current scope's runs, newest first. A `scope` in the filter replaces the current one. */
  async list(filter: RunFilter = {}): Promise<RunView[]> {
    const rows = await this.store.list({ ...filter, scope: filter.scope ?? this.scope() })
    return this.withExecutions(await this.toViews(rows))
  }

  async get(runId: string): Promise<{ run: RunRow; steps: StepRow[] } | null> {
    return this.store.get(runId)
  }

  /** The output of a finished run, decoded. */
  async output(runId: string): Promise<unknown> {
    const found = await this.store.get(runId)
    return found ? this.decode(runId, found.run.output) : undefined
  }

  /**
   * Resolves when the run stops being `pending` or `running`, in this tab or another. With `ended`,
   * it also waits out `waiting`. Rejects if the run is missing or the store can't read it.
   */
  wait(runId: string, options: { ended?: boolean } = {}): Promise<RunRow> {
    return new Promise((resolve, reject) => {
      const check = () => {
        this.store
          .get(runId)
          .then((found) => {
            if (!found) {
              unsubscribe()
              reject(new Error(`No run ${runId}`))
            } else if (options.ended ? !isLive(found.run.status) : !this.moving(found.run)) {
              unsubscribe()
              resolve(found.run)
            }
          })
          .catch((error) => {
            unsubscribe()
            reject(error)
          })
      }
      this.refreshListeners.add(check)
      const unsubscribe = () => {
        this.refreshListeners.delete(check)
      }
      check()
    })
  }

  private moving(run: RunRow): boolean {
    return run.status === 'pending' || run.status === 'running'
  }

  /** Try again: re-enters a failed run, or re-asks a reconcile that couldn't tell. */
  async retry(runId: string): Promise<void> {
    await this.executions.get(runId)?.done
    const found = await this.store.get(runId)
    if (!found) return
    const { status } = found.run
    if (status === 'failed' || status === 'waiting') this.launch(runId, { force: true })
  }

  /**
   * Stops a run. One executing here or in another tab gets `stopRequestedAt` written before its
   * signal aborts, and ends `stopped` when its step returns, or on the next host if the process dies
   * first. Resolves once the request is written here, or posted to the tab that holds the run.
   */
  async stop(runId: string): Promise<void> {
    const here = this.executions.get(runId)
    if (here) return this.stopExecution(here)
    if (!(await this.endIdleRun(runId, 'stopped'))) this.bus?.post({ type: 'stop', runId })
  }

  /** Records the stop, then aborts. A write that fails still aborts: the step stops either way. */
  private async stopExecution(execution: Execution): Promise<void> {
    if (execution.abort.signal.aborted) return
    if (!execution.halt) {
      const run = this.patch({ stopRequestedAt: this.now() })
      try {
        if (await this.store.write(execution.runId, execution.claim, { run })) {
          execution.row = { ...execution.row, ...run }
          this.changed()
        }
      } catch (error) {
        this.emit({ type: 'store.write_failed', runId: execution.runId, error })
      }
    }
    execution.abort.abort()
  }

  /** The author gives up on a run that's waiting or failed. */
  async abandon(runId: string): Promise<void> {
    await this.endIdleRun(runId, 'interrupted', ['waiting', 'failed'])
  }

  /** Sets `dismissedAt` on an ended run. Leaves `updatedAt`, so pruning still goes by when it ended. */
  async dismiss(runId: string): Promise<void> {
    await this.moveIdle(
      runId,
      (status) => !isLive(status),
      (run) => ({ dismissedAt: this.now(), updatedAt: run.updatedAt }),
    )
  }

  /** A resource has arrived: resumes the runs waiting on it. */
  async nudge(resource: string): Promise<void> {
    const rows = await this.store.list({ live: true, scope: this.scope() })
    for (const run of rows) {
      if (run.status !== 'waiting' || run.waitingFor !== resource) continue
      // A run that has just parked is still letting go of its lock.
      await this.executions.get(run.id)?.done
      this.launch(run.id, { force: true })
    }
  }

  /** The last known runs of the current scope, for `useSyncExternalStore`. */
  snapshot = (): RunView[] => this.views

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Resolves when nothing is executing in this tab. */
  async settled(): Promise<void> {
    await this.ready
    while (this.executions.size > 0 || this.starting.size > 0 || this.sweeps.running) {
      await Promise.allSettled([
        ...[...this.executions.values()].map((execution) => execution.done),
        ...this.starting.values(),
        ...(this.sweeps.running ? [this.sweeps.running] : []),
      ])
    }
    // A refresh can start another as it ends; readers should see the last one.
    while (this.refreshes.running) await this.refreshes.running
  }

  close(): void {
    this.closed = true
    for (const waiter of this.waiters.values()) waiter.abort()
    this.waiters.clear()
    this.unsubscribeBus?.()
    this.removeVisibility?.()
    this.bus?.close?.()
  }

  /* ---------------------------------------------------------------- finding work */

  /** Claims every in-scope live run with a free lock, and queues behind the ones held elsewhere. */
  sweep(): Promise<void> {
    return this.sweeps.run()
  }

  private async sweepOnce(): Promise<void> {
    if (this.closed) return
    const rows = await this.store.list({ live: true, scope: this.scope() })
    for (const run of rows) {
      if (run.status === 'waiting') {
        if (await this.canResume(run.waitingFor)) this.launch(run.id, { force: true })
        continue
      }
      this.launch(run.id, {})
    }
    await this.prune()
    // Not `changed`: another tab's sweep answers a nudge, and two would nudge each other forever.
    this.refresh()
  }

  /** A run parked for `locks` by a host without exclusive locks can go on under one that has them. */
  private async canResume(waitingFor: string | null | undefined): Promise<boolean> {
    if (!waitingFor) return false
    if (waitingFor === WAITING_FOR_LOCKS) return this.locks.exclusive
    return this.hasResource(waitingFor)
  }

  private async hasResource(name: string): Promise<boolean> {
    const provide = this.resources[name]
    if (!provide) return false
    try {
      return (await provide()) != null
    } catch {
      return false
    }
  }

  private async prune(): Promise<void> {
    const now = this.now()
    if (now - this.lastPrune < PRUNE_EVERY_MS) return
    this.lastPrune = now
    await this.store
      .prune({ terminal: now - COMPLETED_KEEP_MS, failed: now - FAILED_KEEP_MS })
      .catch((error) => this.emit({ type: 'prune.failed', error }))
  }

  private lockName(runId: string): string {
    return `runs:${this.namespace}:${runId}`
  }

  /** On the grant the holder has gone: this tab takes the run over, even while it's hidden. */
  private queueForLock(runId: string): void {
    if (this.closed || this.waiters.has(runId)) return
    const waiter = new AbortController()
    this.waiters.set(runId, waiter)
    this.locks
      .wait(this.lockName(runId), waiter.signal)
      .then((held) => {
        this.waiters.delete(runId)
        if (held) this.launch(runId, { held })
      })
      .catch((error) => {
        this.waiters.delete(runId)
        this.emit({ type: 'restore.failed', runId, error })
      })
  }

  private onBus(message: RunBusMessage): void {
    if (message.type === 'stop') {
      const execution = this.executions.get(message.runId)
      if (execution) void this.stopExecution(execution)
      return
    }
    this.refresh()
    void this.sweep()
  }

  /* ---------------------------------------------------------------- one execution */

  private launch(runId: string, how: { held?: Held; force?: boolean }): void {
    if (this.closed || this.executions.has(runId) || this.starting.has(runId)) {
      how.held?.release()
      return
    }
    const begun = this.begin(runId, how)
      .catch((error) => this.emit({ type: 'restore.failed', runId, error }))
      .finally(() => {
        this.starting.delete(runId)
      })
    this.starting.set(runId, begun)
  }

  private async begin(runId: string, how: { held?: Held; force?: boolean }): Promise<void> {
    const held = how.held ?? (await this.locks.tryHold(this.lockName(runId)))
    if (!held) {
      this.queueForLock(runId)
      return
    }
    let handedOver = false
    try {
      const found = await this.store.get(runId)
      if (!found || !this.mayRun(found.run, how.force ?? false)) return
      const definition = this.definitions.get(found.run.kind)
      if (!definition) {
        this.emit({ type: 'run.unknown_kind', runId })
        return
      }
      if (found.run.version > definition.version) {
        // An old bundle in a stale tab: the run belongs to a newer one.
        this.emit({ type: 'run.newer_version', runId })
        return
      }
      const claim = found.run.claim + 1
      if (!(await this.store.claim(runId, found.run.claim))) return

      const execution: Execution = {
        runId,
        claim,
        row: { ...found.run, claim },
        definition,
        unplanned: new Set(),
        abort: new AbortController(),
        steps: new Map(found.steps.map((step) => [step.key, step])),
        seen: new Set(),
        done: Promise.resolve(),
      }
      execution.done = this.drive(execution, definition, found.run)
        .catch((error) => this.emit({ type: 'store.write_failed', runId, error }))
        .finally(() => {
          this.executions.delete(runId)
          held.release()
          this.changed()
        })
      this.executions.set(runId, execution)
      handedOver = true
    } finally {
      if (!handedOver) held.release()
    }
  }

  private mayRun(run: RunRow, force: boolean): boolean {
    if (run.scope !== this.scope()) return false
    if (run.status === 'pending' || run.status === 'running') return true
    if (force) return run.status === 'waiting' || run.status === 'failed'
    return false
  }

  private async drive(execution: Execution, definition: RunDefinition, stored: RunRow): Promise<void> {
    const { runId } = execution
    try {
      if (stored.stopRequestedAt != null) {
        execution.halt = { kind: 'stopped' }
        throw new Halt()
      }
      if (stored.version < definition.version) {
        const steps = [...execution.steps.values()]
        if (!(await definition.migrate?.(stored, steps))) await this.interrupt(execution)
      }
      await this.commit(execution, {
        run: this.patch({
          status: 'running',
          version: definition.version,
          waitingFor: null,
          failedStep: null,
          error: null,
          ...(await this.planPatch(execution)),
        }),
      })
      this.emit({ type: 'run.started', runId })

      const input = execution.input ? execution.input.value : await this.decode(runId, stored.input)
      const output = await definition.run(this.contextFor(execution), input)
      if (execution.halt) throw new Halt()
      this.throwIfStopped(execution)
      const encoded = await this.encode(runId, output)
      await this.commit(
        execution,
        { run: this.patch({ status: 'completed', currentStep: null, ...(encoded !== undefined ? { output: encoded } : {}) }) },
        this.retryMs.completed,
      )
      this.emit({ type: 'run.finished', runId, status: 'completed' })
    } catch (error) {
      await this.conclude(execution, error)
    }
  }

  /** Writes how an execution ended. Definitions can swallow a throw; `halt` can't be swallowed. */
  private async conclude(execution: Execution, error: unknown): Promise<void> {
    const { runId } = execution
    const halt = execution.halt
    if (halt?.kind === 'stale' || halt?.kind === 'recorded') return
    if (halt?.kind === 'store') {
      this.emit({ type: 'store.write_failed', runId, error: halt.error })
      return
    }
    let run: Partial<RunRow>
    if (halt?.kind === 'stopped') {
      run = { status: 'stopped', currentStep: null }
    } else if (halt?.kind === 'step-failed') {
      run = { status: 'failed', currentStep: null, failedStep: halt.step, error: halt.error }
    } else {
      run = { status: 'failed', currentStep: null, failedStep: null, error: errorRow(error) }
    }
    try {
      await this.commit(execution, { run: this.patch(run) })
      this.emit({ type: 'run.finished', runId, status: run.status as RunStatus })
    } catch {
      if (execution.halt?.kind === 'store') {
        this.emit({ type: 'store.write_failed', runId, error: execution.halt.error })
      }
    }
  }

  /**
   * `{ plan }` when the definition's plan differs from the row's, else nothing. A plan that throws,
   * rejects or isn't a list of entries is reported and changes nothing.
   */
  private async planPatch(execution: Execution, completed?: [string, unknown]): Promise<Partial<RunRow>> {
    const { plan } = execution.definition
    if (!plan) return {}
    try {
      if (!execution.results) {
        const results = new Map<string, unknown>()
        for (const step of execution.steps.values()) {
          if (step.status === 'completed') results.set(step.key, await this.decode(execution.runId, step.result))
        }
        execution.results = results
      }
      // The step completing now isn't in `execution.steps` until its write lands.
      if (completed) execution.results.set(completed[0], completed[1])
      execution.input ??= { value: await this.decode(execution.runId, execution.row.input) }
      const entries = await this.bounded(execution, plan(execution.input.value, execution.results))
      if (!Array.isArray(entries)) throw new Error('A plan must be a list of entries')
      const next = entries.map((entry): PlanEntry => {
        const { key, label } = (entry ?? {}) as Partial<PlanEntry>
        if (typeof key !== 'string') throw new Error('A plan entry needs a string key')
        if (label !== undefined && typeof label !== 'string') throw new Error('A plan entry’s label must be a string')
        return label === undefined ? { key } : { key, label }
      })
      if (JSON.stringify(next) === JSON.stringify(execution.row.plan ?? null)) return {}
      return { plan: next }
    } catch (error) {
      this.emit({ type: 'plan.failed', runId: execution.runId, error })
      return {}
    }
  }

  /** `work`, or a rejection once `planTimeoutMs` passes or the run is stopped. */
  private bounded<T>(execution: Execution, work: T | Promise<T>): Promise<T> {
    const { signal } = execution.abort
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const cut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`The plan took longer than ${this.planTimeoutMs}ms`)), this.planTimeoutMs)
      onAbort = () => reject(new Error('The run was stopped while its plan was worked out'))
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort)
    })
    return Promise.race([Promise.resolve(work), cut]).finally(() => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort!)
    })
  }

  private patch(run: Partial<RunRow>): Partial<RunRow> {
    return { ...run, updatedAt: this.now() }
  }

  /** A refused write ends the execution quietly; a store that keeps failing leaves the row to a sweep. */
  private async commit(execution: Execution, change: RunChange, retryMs = this.retryMs.default): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const written = await this.store.write(execution.runId, execution.claim, change)
        if (!written) {
          execution.halt = { kind: 'stale' }
          throw new Halt()
        }
        // Before `changed`, so the refresh it starts sees the step.
        if (change.step) execution.steps.set(change.step.key, change.step)
        if (change.run) execution.row = { ...execution.row, ...change.run }
        this.changed()
        return
      } catch (error) {
        if (error instanceof Halt) throw error
        if (attempt >= retryMs.length) {
          execution.halt = { kind: 'store', error }
          throw new Halt()
        }
        await delay(retryMs[attempt]!)
      }
    }
  }

  private throwIfStopped(execution: Execution): void {
    if (execution.halt) throw new Halt()
    if (!execution.abort.signal.aborted) return
    execution.halt = { kind: 'stopped' }
    throw new Halt()
  }

  private async park(execution: Execution, waitingFor: string, step?: string): Promise<never> {
    await this.commit(execution, { run: this.patch({ status: 'waiting', waitingFor, currentStep: null }) })
    this.emit({ type: 'run.parked', runId: execution.runId, step })
    execution.halt = { kind: 'recorded' }
    throw new Halt()
  }

  private async interrupt(execution: Execution, step?: string): Promise<never> {
    await this.commit(execution, { run: this.patch({ status: 'interrupted', currentStep: null }) })
    this.emit({ type: 'run.finished', runId: execution.runId, ...(step !== undefined ? { step } : {}), status: 'interrupted' })
    execution.halt = { kind: 'recorded' }
    throw new Halt()
  }

  private contextFor(execution: Execution): RunContext {
    const ctx: RunContext = {
      runId: execution.runId,
      signal: execution.abort.signal,
      step: (key, options, body) => this.step(execution, ctx, key, options, body),
      need: async <T>(resource: string) => {
        this.throwIfStopped(execution)
        const provide = this.resources[resource]
        if (!provide) throw new Error(`No resource ${resource}`)
        const value = await provide()
        if (value != null) return value as T
        return this.park(execution, resource)
      },
    }
    return ctx
  }

  private async step<T>(
    execution: Execution,
    ctx: RunContext,
    key: string,
    options: StepOptions<T>,
    body: (scope: StepScope) => Promise<T> | T,
  ): Promise<T> {
    this.throwIfStopped(execution)
    if (execution.seen.has(key)) throw new Error(`Step ${key} ran twice in one run`)
    execution.seen.add(key)
    this.checkPlanned(execution, key)

    const row = execution.steps.get(key)
    if (row?.status === 'completed' && !this.expired(execution, row, options)) {
      return (await this.decode(execution.runId, row.result)) as T
    }

    if (row && row.status !== 'completed') {
      const settled = await this.settleUnfinished<T>(execution, ctx, row, options.onResume)
      if (settled) return settled.result
    }

    if (typeof options.onResume === 'object' && !this.locks.exclusive) {
      return this.park(execution, WAITING_FOR_LOCKS, key)
    }

    let retriesLeft = options.onResume === 'stop' ? 0 : (options.retry?.attempts ?? 0)
    let backoffMs = options.retry?.backoffMs ?? 0
    for (;;) {
      const outcome = await this.attempt(execution, key, body)
      if ('result' in outcome) return outcome.result
      const { error } = outcome
      if (execution.abort.signal.aborted) {
        execution.halt = { kind: 'stopped' }
        throw new Halt()
      }
      if (retriesLeft <= 0 || !(options.retry?.when?.(error) ?? true)) {
        execution.halt = { kind: 'step-failed', step: key, error: errorRow(error) }
        throw new Halt()
      }
      retriesLeft -= 1
      await delay(backoffMs, execution.abort.signal)
      backoffMs *= 2
      this.throwIfStopped(execution)
      // A failed attempt says nothing about whether the effect landed, so it goes through onResume.
      const failed = execution.steps.get(key)!
      const settled = await this.settleUnfinished<T>(execution, ctx, failed, options.onResume)
      if (settled) return settled.result
    }
  }

  private checkPlanned(execution: Execution, key: string): void {
    const { plan } = execution.row
    if (!execution.definition.plan || !Array.isArray(plan) || execution.unplanned.has(key)) return
    if (plan.some((entry) => entry.key === key)) return
    execution.unplanned.add(key)
    this.emit({ type: 'step.unplanned', runId: execution.runId, step: key })
  }

  /** Once a later step has finished on this result, nothing needs it fresh. */
  private expired(execution: Execution, row: StepRow, options: StepOptions<any>): boolean {
    if (options.maxAgeMs === undefined) return false
    const finishedAt = row.finishedAt ?? row.startedAt
    if (this.now() - finishedAt <= options.maxAgeMs) return false
    return ![...execution.steps.values()].some(
      (step) => step.key !== row.key && step.status === 'completed' && step.startedAt >= finishedAt,
    )
  }

  /** What to do about a step that has an unfinished or failed attempt. Returns a result to skip the body. */
  private async settleUnfinished<T>(
    execution: Execution,
    ctx: RunContext,
    row: StepRow,
    onResume: OnResume<T>,
  ): Promise<{ result: T } | null> {
    if (onResume === 'repeat') return null
    if (onResume === 'stop') {
      // A failure the body reported leaves Try again to the author; a cut-off attempt can't be repeated.
      if (row.status === 'failed') return null
      return this.interrupt(execution, row.key)
    }

    const checkpoints = await this.decodeAll(execution.runId, row.checkpoints)
    let answer
    try {
      answer = await onResume.reconcile(checkpoints, ctx)
    } catch (error) {
      if (error instanceof Halt) throw error
      // A reconcile that couldn't run can't say the effect didn't happen.
      execution.halt = { kind: 'step-failed', step: row.key, error: errorRow(error) }
      throw new Halt()
    }
    if (answer.happened === 'unknown') return this.park(execution, WAITING_FOR_ANSWER, row.key)
    if (answer.happened === false) return null
    const finished: StepRow = {
      key: row.key,
      status: 'completed',
      attempt: row.attempt,
      result: await this.encodeStep(execution, row, answer.result),
      checkpoints: row.checkpoints,
      startedAt: row.startedAt,
      finishedAt: this.now(),
    }
    const plan = await this.planPatch(execution, [row.key, answer.result])
    await this.commit(execution, { step: finished, run: this.patch({ currentStep: null, ...plan }) }, this.retryMs.completed)
    return { result: answer.result }
  }

  private async encodeStep(execution: Execution, row: StepRow, value: unknown): Promise<Encoded | undefined> {
    try {
      return await this.encode(execution.runId, value)
    } catch (error) {
      execution.halt = { kind: 'step-failed', step: row.key, error: errorRow(error) }
      throw new Halt()
    }
  }

  private async attempt<T>(
    execution: Execution,
    key: string,
    body: (scope: StepScope) => Promise<T> | T,
  ): Promise<{ result: T } | { error: unknown }> {
    const previous = execution.steps.get(key)
    const attempt = (previous?.attempt ?? 0) + 1
    const startedAt = this.now()
    const started: StepRow = {
      key,
      status: 'started',
      attempt,
      checkpoints: previous?.checkpoints ?? [],
      startedAt,
    }
    await this.commit(execution, {
      step: started,
      run: this.patch({ currentStep: { key, attempt, startedAt } }),
    })

    const checkpoints = await this.decodeAll(execution.runId, started.checkpoints)
    const scope: StepScope = {
      key: `${execution.runId}:${key}`,
      attempt,
      signal: execution.abort.signal,
      checkpoints,
      checkpoint: async (fact) => {
        const encoded = (await this.encode(execution.runId, fact)) ?? null
        const current = execution.steps.get(key)!
        const next = { ...current, checkpoints: [...current.checkpoints, encoded] }
        await this.commit(execution, { step: next, run: this.patch({}) })
        checkpoints.push(fact)
      },
      report: (detail) => {
        if (!active) return
        execution.progress = { detail }
        this.showProgress(execution)
      },
    }

    let active = true
    let result: T
    try {
      result = await body(scope)
    } catch (error) {
      active = false
      delete execution.progress
      if (error instanceof Halt) throw error
      const failed: StepRow = {
        ...execution.steps.get(key)!,
        status: 'failed',
        error: errorRow(error),
        finishedAt: this.now(),
      }
      await this.commit(execution, { step: failed, run: this.patch({}) })
      return { error }
    }
    // Cleared without a notification: the write below brings the next one.
    active = false
    delete execution.progress

    const current = execution.steps.get(key)!
    const encoded = await this.encodeStep(execution, current, result)
    const finished: StepRow = {
      ...current,
      status: 'completed',
      ...(encoded !== undefined ? { result: encoded } : {}),
      finishedAt: this.now(),
    }
    const plan = await this.planPatch(execution, [key, result])
    await this.commit(execution, { step: finished, run: this.patch({ currentStep: null, ...plan }) }, this.retryMs.completed)
    return { result }
  }

  /* ---------------------------------------------------------------- idle runs */

  /** Ends a run nobody is executing. False if another tab holds it. */
  private endIdleRun(runId: string, status: RunStatus, from?: RunStatus[]): Promise<boolean> {
    return this.moveIdle(
      runId,
      (current) => (from ? from.includes(current) : isLive(current)),
      () => this.patch({ status, currentStep: null, waitingFor: null }),
    )
  }

  /**
   * Changes a run nobody is executing, under its lock, so it can't land between another tab's read
   * and claim. False if another tab holds the lock; true otherwise, whether or not the run moved.
   */
  private async moveIdle(
    runId: string,
    allowed: (status: RunStatus) => boolean,
    patch: (run: RunRow) => Partial<RunRow>,
  ): Promise<boolean> {
    const held = await this.locks.tryHold(this.lockName(runId))
    if (!held) return false
    try {
      const found = await this.store.get(runId)
      if (!found || !allowed(found.run.status)) return true
      const { claim } = found.run
      if (!(await this.store.claim(runId, claim))) return true
      if (await this.store.write(runId, claim + 1, { run: patch(found.run) })) this.changed()
      return true
    } finally {
      held.release()
    }
  }

  /* ---------------------------------------------------------------- values and views */

  private encode(runId: string, value: unknown): Promise<Encoded | undefined> {
    return encodeValue(value, {
      redact: this.redact,
      putBlob: async (blob) => {
        const id = crypto.randomUUID()
        await this.store.putBlob(runId, id, blob)
        return id
      },
    })
  }

  private decode(runId: string, value: Encoded | undefined): Promise<unknown> {
    return decodeValue(value, (id) => this.store.getBlob(runId, id))
  }

  private decodeAll(runId: string, values: Encoded[]): Promise<unknown[]> {
    return Promise.all(values.map((value) => this.decode(runId, value)))
  }

  /** A live run executing elsewhere costs one `get` for its steps; `withExecutions` fills in this host's. */
  private async toViews(rows: RunRow[]): Promise<RunView[]> {
    const held = await this.locks.heldNames().catch(() => new Set<string>())
    const views = await Promise.all(
      rows.map(async (run): Promise<RunView> => {
        if (this.executions.has(run.id)) return { ...run, heldBy: 'here' }
        const heldBy = held.has(this.lockName(run.id)) ? 'other-tab' : 'none'
        if (!isLive(run.status)) return { ...run, heldBy }
        const found = await this.store.get(run.id)
        return { ...run, heldBy, steps: summaries(found?.steps ?? []) }
      }),
    )
    return views.sort((a, b) => b.createdAt - a.createdAt)
  }

  /** Puts the steps and progress of the runs executing here on their views, without a store read. */
  private withExecutions(views: RunView[]): RunView[] {
    return views.map((view) => {
      const execution = this.executions.get(view.id)
      if (!execution || !isLive(view.status)) return view
      const { progress: _stale, ...rest } = view
      return {
        ...rest,
        steps: summaries(execution.steps.values()),
        ...(execution.progress ? { progress: execution.progress.detail } : {}),
      }
    })
  }

  /** Adds the runs executing here that a read made before they existed left out. */
  private withMissingExecutions(views: RunView[]): RunView[] {
    const listed = new Set(views.map((view) => view.id))
    const scope = this.scope()
    const missing = [...this.executions.values()].filter(
      (execution) => !listed.has(execution.runId) && execution.row.scope === scope && isLive(execution.row.status),
    )
    if (missing.length === 0) return views
    return [...views, ...missing.map((execution) => this.executionView(execution))].sort(
      (a, b) => b.createdAt - a.createdAt,
    )
  }

  private executionView(execution: Execution): RunView {
    return {
      ...execution.row,
      heldBy: 'here',
      steps: summaries(execution.steps.values()),
      ...(execution.progress ? { progress: execution.progress.detail } : {}),
    }
  }

  /** Replaces one view, so the others keep their identity, and tells subscribers. */
  private showProgress(execution: Execution): void {
    if (!execution.progress) return this.notify()
    const index = this.views.findIndex((view) => view.id === execution.runId)
    if (index >= 0) {
      const views = [...this.views]
      views[index] = { ...views[index]!, progress: execution.progress.detail }
      this.views = views
    } else {
      this.views = this.withMissingExecutions(this.views)
    }
    this.notify()
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }

  /** Tells this tab's readers and the other tabs that something moved. */
  private changed(): void {
    this.bus?.post({ type: 'changed' })
    this.refresh()
  }

  /**
   * Rereads the current scope's runs for `snapshot`, then tells subscribers. A failed read keeps the
   * last views, says so, and still tells them, so `wait` doesn't hang on a store that can't list.
   */
  private refresh(): void {
    void this.refreshes.run()
  }
}
