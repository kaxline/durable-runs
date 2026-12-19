/** Plain JSON. Core encodes every value before a store sees it, so any backend can keep it as text. */
export type Encoded = null | boolean | number | string | Encoded[] | { [key: string]: Encoded }

export type RunStatus =
  | 'pending'
  | 'running'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'stopped'

export const LIVE_STATUSES: readonly RunStatus[] = ['pending', 'running', 'waiting']

export function isLive(status: RunStatus): boolean {
  return LIVE_STATUSES.includes(status)
}

/** Whether a run passes a list filter. Every store and `useRuns` apply this one rule. */
export function matchesFilter(run: RunRow, filter: RunFilter): boolean {
  return (
    (filter.live === undefined || isLive(run.status) === filter.live) &&
    (filter.kind === undefined || run.kind === filter.kind) &&
    (filter.scope === undefined || run.scope === filter.scope) &&
    (filter.subject === undefined || run.subjects.includes(filter.subject))
  )
}

/**
 * The `updatedAt` before which `prune` removes an ended run: `failed` for failed and interrupted
 * runs, `terminal` for the rest. Null for a live run, which is never pruned.
 */
export function pruneCutoff(run: RunRow, before: { terminal: number; failed: number }): number | null {
  if (isLive(run.status)) return null
  return run.status === 'failed' || run.status === 'interrupted' ? before.failed : before.terminal
}

/**
 * `waitingFor` of a run whose reconcile answered `unknown`. Only `retry()` leaves it: no resource
 * arrives for it, so no sweep or nudge resumes the run.
 */
export const WAITING_FOR_ANSWER = 'answer'

/**
 * `waitingFor` of a run parked at a reconcile step because locks aren't exclusive (no
 * `navigator.locks`). `retry()` leaves it, and so does a sweep by a host whose locks are exclusive.
 */
export const WAITING_FOR_LOCKS = 'locks'

/** A resource name, or one of the two waits the engine parks a run in. No resource may use those names. */
export type WaitingFor = typeof WAITING_FOR_ANSWER | typeof WAITING_FOR_LOCKS | (string & {})

export type ErrorRow = { name: string; message: string }

export type RunRow = {
  /** Row format, for a store's migrations. */
  format: 1
  id: string
  kind: string
  version: number
  status: RunStatus
  /** Incremented by every claim; a write made under an older claim is refused. */
  claim: number
  scope: string
  subjects: string[]
  dedupeKey?: string
  input?: Encoded
  output?: Encoded
  /**
   * The resource a `waiting` run needs, `WAITING_FOR_ANSWER` when a reconcile couldn't tell, or
   * `WAITING_FOR_LOCKS` when a reconcile step met non-exclusive locks.
   */
  waitingFor?: WaitingFor | null
  currentStep?: { key: string; attempt: number; startedAt: number } | null
  failedStep?: string | null
  error?: ErrorRow | null
  dismissedAt?: number | null
  /**
   * When `stop` reached the run while a step was executing. A run resumed with it set ends `stopped`
   * without running its function again, so a crash during the step's cleanup doesn't carry the work on.
   */
  stopRequestedAt?: number | null
  /** The definition's latest plan, in order. Absent when the definition has none. */
  plan?: PlanEntry[] | null
  createdAt: number
  updatedAt: number
}

export type StepRow = {
  key: string
  status: 'started' | 'completed' | 'failed'
  attempt: number
  result?: Encoded
  checkpoints: Encoded[]
  error?: ErrorRow
  startedAt: number
  finishedAt?: number
}

export type RunFilter = {
  live?: boolean
  kind?: string
  scope?: string
  subject?: string
}

export type RunChange = { run?: Partial<RunRow>; step?: StepRow }

/**
 * What a backend must provide. It asks for no general transactions and no query language, so it
 * fits a key-value store, SQL or an append-only file. `./testing` holds the promises as checks.
 */
export interface RunStore {
  readonly durable: boolean
  open(): Promise<void>
  /** Inserts, or returns the live row with the same `kind` and `dedupeKey`. */
  create(run: RunRow): Promise<RunRow>
  /** Compare-and-set: moves `claim` from `expected` to `expected + 1`. */
  claim(runId: string, expected: number): Promise<boolean>
  /** All or nothing, refused when `claim` is stale, resolved once it would survive a tab crash. */
  write(runId: string, claim: number, change: RunChange): Promise<boolean>
  get(runId: string): Promise<{ run: RunRow; steps: StepRow[] } | null>
  list(filter: RunFilter): Promise<RunRow[]>
  putBlob(runId: string, blobId: string, blob: Blob): Promise<void>
  getBlob(runId: string, blobId: string): Promise<Blob | null>
  /** Removes runs last updated before the cutoffs with their steps and blobs, and older orphan blobs. */
  prune(before: { terminal: number; failed: number }): Promise<void>
  close?(): void
}

export type ReconcileAnswer<T> =
  | { happened: true; result: T }
  | { happened: false }
  | { happened: 'unknown' }

export type OnResume<T> =
  | 'repeat'
  | 'stop'
  | { reconcile: (checkpoints: unknown[], ctx: RunContext) => Promise<ReconcileAnswer<T>> }

export type StepRetry = {
  attempts: number
  backoffMs: number
  when?: (err: unknown) => boolean
}

export type StepOptions<T> = {
  onResume: OnResume<T>
  /** A completed step older than this runs again. */
  maxAgeMs?: number
  retry?: StepRetry
}

export type StepScope = {
  /** `${runId}:${stepKey}`, the same on every attempt. */
  key: string
  attempt: number
  signal: AbortSignal
  /** Commits a fact and resolves once it's durable. */
  checkpoint: (fact: unknown) => Promise<void>
  /** What earlier attempts and this one committed. */
  checkpoints: unknown[]
  /**
   * Sets the run's `progress` on this host's views and tells subscribers. Kept in memory only: not
   * encoded, not journaled, not sent to other tabs. Cleared when the step ends; ignored after that.
   */
  report: (detail: unknown) => void
}

export type RunContext = {
  runId: string
  signal: AbortSignal
  step: <T>(key: string, options: StepOptions<T>, body: (scope: StepScope) => Promise<T> | T) => Promise<T>
  /** A resource, or parks the run as `waiting` until the host nudges it. */
  need: <T = unknown>(resource: string) => Promise<T>
}

/** One step of a definition's plan. `label` is for display; the engine never reads it. */
export type PlanEntry = { key: string; label?: string }

export type RunDefinition<I = any, O = any> = {
  kind: string
  version: number
  run: (ctx: RunContext, input: I) => Promise<O>
  /**
   * The whole run's steps in order, done ones included, from the input and the results of the
   * steps completed so far. Worked out by the executing host and written on the row.
   */
  plan?: (input: NoInfer<I>, results: ReadonlyMap<string, unknown>) => PlanEntry[] | Promise<PlanEntry[]>
  /** Says whether a run journaled by an older version fits this one. Without it, it's interrupted. */
  migrate?: (run: RunRow, steps: StepRow[]) => boolean | Promise<boolean>
}

export type Held = { release: () => void }

export interface RunLocks {
  /** False when the platform can't keep two tabs out of one run. */
  readonly exclusive: boolean
  tryHold: (name: string) => Promise<Held | null>
  /** Queues for the lock. Resolves null if `signal` aborts first. */
  wait: (name: string, signal: AbortSignal) => Promise<Held | null>
  /** Names held by anyone, this tab included. */
  heldNames: () => Promise<Set<string>>
}

export type RunBusMessage = { type: 'changed' } | { type: 'stop'; runId: string }

export interface RunBus {
  post: (message: RunBusMessage) => void
  subscribe: (listener: (message: RunBusMessage) => void) => () => void
  close?: () => void
}

export type RunEvent = {
  type:
    | 'run.started'
    | 'run.finished'
    | 'run.parked'
    | 'run.unknown_kind'
    | 'run.newer_version'
    | 'locks.unavailable'
    | 'store.unavailable'
    | 'store.write_failed'
    | 'restore.failed'
    | 'prune.failed'
    | 'step.unplanned'
    | 'plan.failed'
  runId?: string
  step?: string
  status?: RunStatus
  error?: unknown
}

export type HeldBy = 'here' | 'other-tab' | 'none'

/** A step row without its result and checkpoints, for a progress screen. */
export type StepSummary = Pick<StepRow, 'key' | 'status' | 'attempt' | 'startedAt' | 'finishedAt' | 'error'>

export type RunView = RunRow & {
  heldBy: HeldBy
  /** A live run's steps, in the order they started. Absent on an ended run: `get` reads those. */
  steps?: StepSummary[]
  /** The detail of the last `report` from the step executing in this host, if any. */
  progress?: unknown
}

export type StartOptions = { dedupeKey?: string; subjects?: string[] }
