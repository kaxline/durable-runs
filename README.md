# durable-runs

A step journal for work in the browser that takes several steps and may outlive the page. Each
step's start, result and checkpoints are written to a journal in IndexedDB (or a store of your
own), so a run that was cut off by a closed tab, a reload or a crash picks up where it stopped.

"Durable" has a narrow meaning here. A run resumes on the next load of the page, in any tab of the
same browser. Nothing runs without a tab: there is no service worker and no Background Sync, so
work stops when the last tab closes and continues when one opens again.

## Install

```sh
npm install durable-runs
```

The package is ESM only and has six entry points. Two of them need a peer dependency, which you
install yourself.

| entry | what it holds | needs |
| --- | --- | --- |
| `durable-runs` | `defineRun`, `createRuns`, the types, value encoding, locks | nothing |
| `durable-runs/memory` | `memoryStore`, not durable, for tests and as a fallback | nothing |
| `durable-runs/dexie` | `dexieStore`, on IndexedDB | `dexie` `^4.4.6` |
| `durable-runs/sqlite` | `sqliteStore`, on a SQLite database you open | nothing: you pass the handle |
| `durable-runs/react` | `useRuns` and `useRun` | `react` `^19.0.0` |
| `durable-runs/testing` | `storeContract`, `crashMatrix`, `EffectLedger` | nothing |

The core uses only web platform APIs (IndexedDB through the store, Web Locks, BroadcastChannel,
`crypto.randomUUID`) and touches none of them at import time, so it can be imported during SSR or
in Node tests. It also runs in Node; see [Node and other process hosts](#node-and-other-process-hosts).

## Defining a run

A run definition is a plain async function. Each piece of work that has an effect, or that is slow
enough to be worth not repeating, goes in a step:

```ts
import { defineRun } from 'durable-runs'

type ImportInput = { url: string; itemId: string }

export const importPage = defineRun({
  kind: 'import-page',
  version: 1,
  async run(ctx, input: ImportInput) {
    const page = await ctx.step('fetch', { onResume: 'repeat', maxAgeMs: 10 * 60_000 }, ({ signal }) =>
      fetchPage(input.url, signal),
    )
    if (!page.ok) return { result: 'unreachable' }
    const summary = await ctx.step('summarize', { onResume: 'repeat' }, () => summarize(page.text))
    await ctx.step('save', { onResume: 'repeat' }, ({ key }) => saveItem(input.itemId, summary, key))
    return { result: 'saved' }
  },
})
```

On resume the function runs again from the top. A step that already completed returns its
journaled result without running its body, so the function reaches the first unfinished step with
the same values it had the first time. Two rules follow from that.

Step keys are written by hand and stay the same across releases. A key names the step's journal
entry; renaming one, or changing what a step means, is a new definition `version` (see
[Versions](#versions)). A key can be used once per run; a second `ctx.step` with the same key
throws.

Code between steps may only branch on `input` and on step results. Reading the clock, a random
number, `localStorage` or the network outside a step gives a different answer on replay, and the
function can then take a path the journal doesn't match. Put such reads in a step of their own.

A step body receives `{ key, attempt, signal, checkpoint, checkpoints, report }`:

- `key` is `` `${runId}:${stepKey}` `` and is the same on every attempt, so it can be sent to a
  server as an idempotency key.
- `attempt` counts from 1.
- `signal` aborts when the run is stopped. A body that ignores it runs to the end, and the run is
  marked `stopped` only once the body returns.
- `checkpoint(fact)` commits a fact to the journal and resolves once it is stored, for use the
  moment something worth remembering exists, such as a job id the server returned.
- `checkpoints` holds the facts that earlier attempts and this one committed.
- `report(detail)` sets the run's `progress` to `detail`, for a progress screen, and tells this
  host's subscribers. `detail` can be any value: it isn't encoded, journaled or sent to other tabs,
  so only the host executing the run sees it. `progress` clears when the step completes, fails or
  is halted, and a `report` after that is ignored.

### What a journal may hold

`input`, step results, checkpoints and the run's output may hold JSON values, `bigint`, `Date`,
`Blob` and `File`. A `File` comes back with its name, type and `lastModified`. Bytes are written
before the row that names them.

Anything else is refused with a `RunValueError` when it is written, with the same message on every
store: functions, class instances (`Map`, `URL`, an SDK client), `NaN` and `Infinity`, circular
values, and `undefined` or holes in arrays. Object keys whose value is `undefined` are dropped. A refused input makes
`start` reject; a refused step result fails the run at that step.

A run holds ids, never live objects. Functions, clients and wallets come from variables the
definition closes over, or from `ctx.need` (see [Waiting for a resource](#waiting-for-a-resource)).

### A step plan

A progress screen lists the steps still to come, which the journal doesn't know yet. A definition
can declare them with `plan(input, results)`: the whole run's steps in order, done ones included,
from the input and the results of the steps completed so far, by key. Each entry is
`{ key, label? }`; `label` is for display.

```ts
import { defineRun } from 'durable-runs'

const uploadFolder = defineRun({
  kind: 'upload-folder',
  version: 1,
  async run(ctx, input: { folder: string }) {
    const names = await ctx.step('list', { onResume: 'repeat' }, () => listFiles(input.folder))
    for (const name of names) {
      await ctx.step(`upload:${name}`, { onResume: 'repeat' }, () => uploadFile(name))
    }
  },
  plan: (_input, results) => [
    { key: 'list', label: 'Find the files' },
    ...((results.get('list') as string[] | undefined) ?? []).map((name) => ({
      key: `upload:${name}`,
      label: `Upload ${name}`,
    })),
  ],
})
```

Put `plan` after `run`: TypeScript takes the input's type from the first of the two, and `plan`
first leaves it `unknown`.

The host executing the run works the plan out when an execution starts and again as each step
completes, and writes it on the row as `plan` in the same write, so every view in every tab has
it and a restart keeps it. A screen shows `view.steps` in the order they started, then the
planned keys with no step yet as pending:

```ts
import type { RunView } from 'durable-runs'

function pendingSteps(view: RunView) {
  const started = new Set(view.steps?.map((step) => step.key))
  return (view.plan ?? []).filter((entry) => !started.has(entry.key))
}
```

- Each step's completed write waits for the plan, so keep it fast and free of side effects, and
  treat `results` as read-only: on the first execution they are the values later steps get.
- A plan that throws, rejects, returns something other than a list of entries with string keys,
  takes longer than `planTimeoutMs` (a `createRuns` option, default 1000) or is still running when
  the run is stopped emits `plan.failed` and leaves the last plan on the row. The run goes on as it
  would have.
- On the first execution `results` holds the values the bodies returned. After a resume it holds
  the journal's decoded values, so keys in `redactKeys` are absent there.
- A step whose key the latest plan doesn't list emits `step.unplanned`, once per key per
  execution.
- A definition without `plan` writes no `plan` field.

## What happens on resume

Every step says what to do if it is found started and unfinished, which is what a closed tab leaves
behind:

| `onResume` | use for | a step found started and unfinished |
| --- | --- | --- |
| `'repeat'` | reads, overwrites, server calls that are safe twice | runs again with the same `key` |
| `{ reconcile }` | effects that aren't safe twice and have no idempotency key | asks `reconcile`, then acts on its answer |
| `'stop'` | effects that are neither safe twice nor checkable | the run becomes `interrupted` |

`reconcile(checkpoints, ctx)` looks at the world, usually using what the body checkpointed, and
answers one of three things:

| answer | what follows |
| --- | --- |
| `{ happened: true, result }` | the step is `completed` with that result; the body doesn't run |
| `{ happened: false }` | the body runs again |
| `{ happened: 'unknown' }` | the run becomes `waiting` with `waitingFor: 'answer'` (`WAITING_FOR_ANSWER`); nothing is sent |

A reconcile that can't tell must never repeat the effect: it answers `'unknown'`, and the person
decides with Try again (`runs.retry`, which asks `reconcile` again) or by giving up
(`runs.abandon`). A reconcile that throws fails the run without running the body.

```ts
import { defineRun } from 'durable-runs'

export const submitOrder = defineRun({
  kind: 'submit-order',
  version: 1,
  async run(ctx, input: { cartId: string }) {
    return ctx.step(
      'submit',
      {
        onResume: {
          reconcile: async (checkpoints) => {
            const orderId = checkpoints[0] as string | undefined
            if (!orderId) return { happened: 'unknown' }
            const order = await findOrder(orderId)
            return order ? { happened: true, result: order.id } : { happened: false }
          },
        },
      },
      async ({ checkpoint }) => {
        const orderId = await reserveOrderId(input.cartId)
        await checkpoint(orderId)
        await placeOrder(orderId)
        return orderId
      },
    )
  },
})
```

A step whose body threw goes through `onResume` too when it is tried again, because an error such
as a timeout says nothing about whether the effect landed. The exception is `'stop'`: a body that
threw reported its own failure, so Try again runs it again, while a `'stop'` step that was cut off
mid-flight makes the run `interrupted`.

`maxAgeMs` makes a completed step run again on resume if its result is older than that, unless a
later step has already completed using it. It suits results that expire, such as signed URLs.

`retry: { attempts, backoffMs, when }` retries a step whose body threw, up to `attempts` more times,
doubling the delay from `backoffMs` each time. `when(error)` can turn it down for errors that won't
go away. Retries happen only while the tab is open, each one passes through `onResume`, and
`'stop'` steps never retry.

## Waiting for a resource

Some runs need something that can't be journaled and may not be there on resume: a signed-in
session, a connected wallet, a permission. `ctx.need(name)` asks the host for it:

```ts
import { defineRun } from 'durable-runs'

export const publishPost = defineRun({
  kind: 'publish-post',
  version: 1,
  async run(ctx, input: { postId: string }) {
    const draft = await ctx.step('load', { onResume: 'repeat' }, () => loadDraft(input.postId))
    const session = await ctx.need<Session>('session')
    return ctx.step('publish', { onResume: 'repeat' }, ({ key }) => publish(session, draft, key))
  },
})
```

The host passes `resources: { session: () => currentSession() }` to `createRuns`. When the function
returns `null` or `undefined`, the run becomes `waiting` with `waitingFor: 'session'`, lets go of
its lock and stops executing. When the resource arrives, the host calls `runs.nudge('session')` and
the run replays from the top. A sweep (on load, or when the tab becomes visible) also resumes
waiting runs whose resource is now there. A resource never enters the journal, so a resumed run
always gets a fresh one. Asking for a name the host didn't register fails the run.

## The host

`createRuns` is called once per page, above anything that reads runs:

```ts
import { createRuns } from 'durable-runs'
import { dexieStore } from 'durable-runs/dexie'

const runs = createRuns({
  store: dexieStore({ name: 'my-app-runs' }),
  definitions: [importPage, submitOrder, publishPost],
  resources: { session: () => currentSession() },
  scope: () => currentAccountId() ?? 'signed-out',
  redactKeys: ['token', 'authorization'],
  onEvent: (event) => console.debug('runs', event),
})

const run = await runs.start('import-page', { url: 'https://example.com', itemId: 'item-1' }, {
  dedupeKey: 'item-1',
  subjects: ['item-1'],
})
await runs.wait(run.id)
```

The options:

- `store` is where the journal lives. If its `open()` fails, runs carry on in memory and `onEvent`
  receives `store.unavailable`. A store that isn't durable (`memoryStore`) emits the same event.
- `definitions` are the kinds this page can run. A live run of a kind not listed is left alone.
- `resources` are the functions behind `ctx.need`. `createRuns` throws on a key named `answer` or
  `locks`, which `waitingFor` uses for a reconcile that couldn't tell and for missing locks.
- `scope` names whose runs this page should touch, such as the signed-in account. Runs started under
  another scope aren't resumed, so one account's work never resumes under another, and `list`
  leaves them out unless its filter names a `scope` of its own.
- `redactKeys` are object keys stripped from every value before it is written, at any depth. A
  stripped value is absent on replay, so a later step that needs it gets it from `ctx.need`.
- `onEvent` receives `run.started`, `run.finished`, `run.parked`, `run.unknown_kind`,
  `run.newer_version`, `locks.unavailable`, `store.unavailable`, `store.write_failed`,
  `restore.failed`, `prune.failed`, `step.unplanned` and `plan.failed` (see
  [A step plan](#a-step-plan)). An exception thrown by it is ignored.
- `namespace` (default `'default'`) is part of the lock and channel names; pages that share an
  origin but not their runs use different namespaces.
- `locks`, `bus` and `now` replace Web Locks, the BroadcastChannel and the clock. Tests use
  `createLockTable().locksFor('tab')` and `bus: null`.

The methods:

- `start(kind, input, { dedupeKey, subjects })` creates the run and starts it in this tab. With a
  `dedupeKey`, a second `start` of the same kind and key returns the run that is still live instead
  of creating another. `subjects` are ids the run touches, for finding its runs from a record.
- `list(filter)` returns the current scope's runs, newest first, filtered by `live`, `kind` or
  `subject`. A `scope` in the filter replaces the current one. Each carries `heldBy` (see [Tabs](#tabs)),
  and a live run also carries `steps` and `progress`, described after this list.
- `get(runId)` returns the run row and its step rows; `output(runId)` returns the decoded output.
- `wait(runId)` resolves once the run is no longer `pending` or `running`, in this tab or another;
  `wait(runId, { ended: true })` also waits out `waiting`. It rejects if there is no such run or the
  store's `get` throws.
- `retry(runId)` is Try again: it re-enters a `failed` run at the step that failed, through its
  `onResume`, or asks a `waiting` run's `reconcile` again.
- `stop(runId)` writes `stopRequestedAt` on the run, then aborts the step's `signal`. It resolves
  once the request is written, not once the run has stopped. The executing tab waits for the body
  to return before writing `stopped`, so `stopped` is never written while an effect is still in
  flight; `wait(runId)` resolves when it has been. If the process dies before that, for instance
  during the step's cleanup after the abort, the next host ends the run `stopped` without running
  its function again; the step it was in stays `started` in the journal. If another tab is
  executing the run, the stop is sent to that tab, which writes the request. A run nobody is
  executing ends `stopped` at once.
- `abandon(runId)` gives up on a `waiting` or `failed` run; it ends `interrupted`.
- `dismiss(runId)` marks a finished run as seen (`dismissedAt`), for hiding it from a list.
- `nudge(resource)` resumes the runs waiting for that resource.
- `sweep()` looks for live runs to claim or resume, as the host does on its own at start (see
  [Tabs](#tabs)).
- `settled()` resolves when nothing is executing in this tab, `ready` once the store is open and
  the first sweep is done, and `close()` lets go of listeners and lock requests.
- `snapshot()` returns the current scope's runs as last read, in the same shape as `list()`, and
  `subscribe(listener)` calls `listener` whenever that changes. It returns an unsubscribe function.

A live run's view carries `steps`: one summary per step, in the order they started, with `key`,
`status`, `attempt`, `startedAt`, `finishedAt` and `error`, and no results or checkpoints. For a
run executing in this tab they come from memory; for one executing elsewhere, each refresh reads
them with one `get`. An ended run's view has no `steps`, so `get(runId)` is the way to read them.
`progress` holds the last `report` of the step in flight, on the host executing it. A report
changes only that run's view object and tells subscribers without reading or writing the store.
A run executing here is in `snapshot()` from its first step, even before a refresh has read it
from the store, so a report made that early is on its view.

Finished runs are pruned on the sweep, at most once an hour: `completed` and `stopped` runs a day
after they ended, `failed` and `interrupted` runs after a week. `waiting` runs are never pruned.

### React

`durable-runs/react` reads the host through `useSyncExternalStore`:

```tsx
import type { Runs } from 'durable-runs'
import { useRun, useRuns } from 'durable-runs/react'

function RunningList({ runs }: { runs: Runs }) {
  const live = useRuns(runs, { live: true })
  return <ul>{live.map((run) => <li key={run.id}>{run.kind}: {run.status}</li>)}</ul>
}

function RunStatus({ runs, runId }: { runs: Runs; runId: string }) {
  const run = useRun(runs, runId)
  return <p>{run ? `${run.status}, held by ${run.heldBy}` : 'gone'}</p>
}

function RunProgress({ runs, runId }: { runs: Runs; runId: string }) {
  const run = useRun(runs, runId)
  const progress = run?.progress as { done: number; of: number } | undefined
  return (
    <ol>
      {run?.steps?.map((step) => (
        <li key={step.key}>
          {step.key}: {step.status}
          {step.status === 'started' && progress ? ` (${progress.done} of ${progress.of})` : ''}
        </li>
      ))}
    </ol>
  )
}
```

`useRuns(runs, filter)` takes `live`, `kind` and `subject`, read field by field, so an inline object
literal doesn't cause extra renders. `useRun(runs, runId)` renders again only when that run's view
changes, so a `report` from another run leaves it alone.

## Lifecycle

```text
pending → running → completed
             ├────→ failed        a step threw; retry() re-enters it through onResume
             ├────→ waiting       needs a resource or an answer; holds no lock
             ├────→ interrupted   a 'stop' step was cut off, the version doesn't fit, or abandoned
             └────→ stopped       stop() was called
```

`pending`, `running` and `waiting` are live (`isLive`, `LIVE_STATUSES`). A tab that dies leaves
`running` in the row; what tells another tab the run is orphaned is that nobody holds its lock.

## Tabs

Each run has a Web Lock named `runs:<namespace>:<runId>`. A tab executes a run only while it holds
that lock, and the browser releases it when the tab closes or crashes. Every view of a run carries
`heldBy`: `'here'`, `'other-tab'` or `'none'`.

A sweep runs when the host starts, when the tab becomes visible, and when another tab reports a
change. It claims every live run in scope whose lock is free and resumes it. For a run whose lock
another tab holds, it queues a request for that lock, so this tab takes the run over as soon as the
holder dies, even while hidden. Tabs tell each other about changes through a BroadcastChannel
message that carries no data, and then re-read the store.

Each claim increments the run's `claim` number, and every write carries the claim it was made
under. A store refuses a write under an older claim, and that execution ends without writing
anything else. This covers a Stop followed by Try again while the old step is still running, and a
tab that wakes up after another has taken its run over.

Where `navigator.locks` is missing, `createRuns` grants each lock within the tab and emits
`locks.unavailable`. Two tabs could then run the same step, so `{ reconcile }` steps don't start:
the run becomes `waiting` with `waitingFor: 'locks'` (`WAITING_FOR_LOCKS`). `'repeat'` steps still run. A sweep by a host
whose locks are exclusive resumes such a run.

## Node and other process hosts

The core runs in Node, an Electron main process included. A process takes the place of a tab, and
"the next load" is the next launch: a run cut off by a crash or a quit resumes when the process
calls `createRuns` again. `sqliteStore` (see [Stores](#stores)) is the durable store for a process.

Recent Node releases have `navigator.locks` (24.21 does; 24.3 and 22.14 don't), and `createRuns`
uses it when it is there. Node holds those locks per process, so they keep the runs of one process
apart and nothing more. Without `navigator.locks`, `{ reconcile }` steps park as described in
[Tabs](#tabs). When one process is the only one that opens the store, pass
`locks: createLockTable().locksFor('main')`, which is exclusive within the process. Two processes
sharing a store need a lock that spans them, which this package doesn't provide.

Node's `BroadcastChannel` reaches other threads of the same process, not other processes. A
single-threaded host can pass `bus: null`. The default bus doesn't keep the process alive, and
`close()` lets go of it.

There is no `visibilitychange` in Node, so sweeps run when the host starts and when the bus reports
a change. A host that wants more calls `runs.sweep()`, for example on Electron's `powerMonitor`
`resume` event.

CI kills a Node process mid-step and checks that the run resumes on relaunch. Sleeping the machine
is checked by hand with [`examples/checks/node-sleep.mjs`](examples/checks/README.md#a-node-host):

| check | pass when | Node |
| --- | --- | --- |
| Sleep the machine during a step, wake, then `sweep()` | the step carries on as attempt 1, the run completes, and the step after it runs once | not yet checked |

## Versions

A run stores its definition's `version`. Bump it when step keys or what they mean change.

| stored version | what happens |
| --- | --- |
| equal | resumes |
| lower | resumes if the definition's `migrate(run, steps)` returns true, and the run takes the new version; otherwise `interrupted` |
| higher | left alone and `run.newer_version` emitted: this is an old bundle in a stale tab, and the run belongs to a newer one |

## Stores

`dexieStore({ name })` keeps runs, steps and blobs in an IndexedDB database of its own, and commits
with `chromeTransactionDurability: 'strict'` so a write has reached disk before it resolves.
`memoryStore()` keeps them in the page.

`sqliteStore(db, { prefix })` keeps them in a SQLite database you have opened, through
better-sqlite3's `Database`, `node:sqlite`'s `DatabaseSync` or `bun:sqlite`'s `Database`. It creates
its tables on `open()`, named with `prefix` (default `'durable_'`) so they can sit beside your own,
and never closes the handle. Each change is one transaction, and writes begin with `BEGIN IMMEDIATE`.

```ts
import { DatabaseSync } from 'node:sqlite'
import { sqliteStore } from 'durable-runs/sqlite'

const db = new DatabaseSync('app.db')
db.exec('PRAGMA journal_mode = WAL')
db.exec('PRAGMA synchronous = NORMAL')
const sqliteRuns = createRuns({ store: sqliteStore(db), definitions: [importPage], bus: null })
```

The store leaves pragmas to you, and `write` resolves once SQLite has committed, so what a write
survives depends on `synchronous`. In WAL mode, `NORMAL` survives a crash of the process, which is
what the store promises below ask for, but can lose the last commits if the machine loses power.
`FULL` survives that too, at the cost of a sync on every commit. When more than one connection opens
the file, give each a `busy_timeout`; two processes also need locks that span them (see
[Node and other process hosts](#node-and-other-process-hosts)).

A store implements `RunStore`. It asks for no general transactions, no query language and no
structured clone, so it fits a key-value store, SQL or an append-only file:

```ts standalone
interface RunStore {
  readonly durable: boolean
  open(): Promise<void>
  create(run: RunRow): Promise<RunRow>
  claim(runId: string, expected: number): Promise<boolean>
  write(runId: string, claim: number, change: { run?: Partial<RunRow>; step?: StepRow }): Promise<boolean>
  get(runId: string): Promise<{ run: RunRow; steps: StepRow[] } | null>
  list(filter: { live?: boolean; kind?: string; scope?: string; subject?: string }): Promise<RunRow[]>
  putBlob(runId: string, blobId: string, blob: Blob): Promise<void>
  getBlob(runId: string, blobId: string): Promise<Blob | null>
  prune(before: { terminal: number; failed: number }): Promise<void>
  close?(): void
}
```

Values reach a store already encoded as plain JSON (`Encoded`), so it can keep them as text. Each
store must keep these promises:

- `write` commits its run and step changes together or not at all, and resolves only once they
  would survive the tab crashing.
- `write` refuses a stale claim, and `claim` is a compare-and-set: of two racing callers, in
  different tabs included, exactly one wins.
- `create` enforces `dedupeKey` among live runs of the same kind, in the same atomic unit as the
  insert.
- A committed write is visible to the next read from any tab.
- `prune` removes a run's steps and blobs with it, and blobs whose run never landed.

`storeContract` from `durable-runs/testing` checks these from outside, with two limits: it can't observe
an all-or-nothing `write`, and it calls `create` with a duplicate `dedupeKey` one call after the
other, so a dedupe that isn't atomic with the insert still passes. Racing `claim` calls are
checked. It is a list of checks with no test framework attached. Each check gets two handles on one
backend, as two tabs would have:

```ts
import { storeContract } from 'durable-runs/testing'
import { test } from 'bun:test'

for (const check of storeContract) {
  test(check.name, async () => {
    // A fresh database per check: some checks leave live runs behind.
    const name = `contract-${crypto.randomUUID()}`
    const a = myStore(name)
    const b = myStore(name)
    await a.open()
    await b.open()
    await check.run({ a, b })
  })
}
```

### Testing a definition

`crashMatrix` plays a run once to list its journal writes, then for each write crashes the run just
before it and just after it, and resumes on a new host over the same store. It throws on the first
case that doesn't end as the uninterrupted run did, where a step named in `exactlyOnce` had its
effect land twice, where a step changed its `key`, or where the journal holds a redacted key.

The definition is built around an `EffectLedger`, which stands in for the world: the run's fakes
record their effects in it, and it survives the simulated crash.

```ts
import { defineRun } from 'durable-runs'
import { crashMatrix, EffectLedger } from 'durable-runs/testing'

const cases = await crashMatrix({
  definition: (ledger: EffectLedger) =>
    defineRun({
      kind: 'charge',
      version: 1,
      async run(ctx) {
        return ctx.step(
          'charge',
          {
            onResume: {
              reconcile: async () =>
                ledger.happened('charge') ? { happened: true, result: 'charged' } : { happened: false },
            },
          },
          ({ key }) => {
            ledger.hit('charge', key)
            return 'charged'
          },
        )
      },
    }),
  input: {},
  exactlyOnce: ['charge'],
})
console.log(`${cases.length} crash points pass`)
```

`makeStore` runs the matrix over a store of your own instead of memory, and `acceptEnd` allows the
`interrupted` or `waiting` end that a `'stop'` step or an `'unknown'` answer produces.

## Browser limits

A run depends on a few browser behaviours that no unit test can reach. These are the known limits:

| limit | what it means for a run |
| --- | --- |
| Work stops when the last tab of the origin closes | by design: the run resumes on the next load |
| A tab that is frozen, or kept in the back/forward cache, may keep or drop its Web Lock | a second tab might claim a run whose step is still in flight; the claim number stops the old tab's writes, but an effect already sent still lands |
| A machine that sleeps mid-step | the step's network calls may fail on wake; the step completes, fails, or retries as its `retry` says |
| Safari can delete script-writable storage, IndexedDB included, for a site not visited for seven days | a run idle that long can vanish. The package doesn't call `navigator.storage.persist()`, since Firefox prompts the person for it; a host can call it |

The checks below are run by hand with the page in [`examples/checks`](examples/checks), which
describes each one. A cell says what was observed, with the browser version and date; "not yet
checked" means nobody has run it there. Safari's seven-day deletion can't be checked in one
sitting and has no row.

<!-- browser-checks:start -->
| check | pass when | Chromium | Firefox | Safari |
| --- | --- | --- | --- | --- |
| Close the only tab during a step, reopen | the run resumes at that step, attempt 2, then completes | pass: resumed at `wait` attempt 2 and completed (156, 2026-12-14) | not yet checked | not yet checked |
| Two tabs, close the holder during a step | the other tab takes over at once, even hidden | pass while visible: the second tab started attempt 2 at once and completed; a hidden second tab not yet checked (156, 2026-12-14) | not yet checked | not yet checked |
| Close the tab during the `{ reconcile }` step | on resume the effect isn't repeated: the ledger holds one entry | pass, three times: `reconcile` answered `happened`, ledger 1 (156, 2026-12-14) | not yet checked | not yet checked |
| Navigate away during a step and come back (bfcache) | one tab holds the lock; the ledger has one entry | not checked: this embedded build put no page in the bfcache, even a static one. Leaving unloaded the page; on return it resumed at a new attempt, one holder, ledger 1 (156, 2026-12-14) | not yet checked | not yet checked |
| Freeze the holding tab while a second tab is open | recorded as observed | not yet checked | not yet checked | not yet checked |
| Sleep the machine during a step, wake | the step completes or fails with an error; the run isn't left `running` with no lock | not yet checked | not yet checked | not yet checked |
| A `File` input after a resume | same name, size and bytes | pass: same name, size and SHA-256 after a resume (156, 2026-12-14) | not yet checked | not yet checked |

Chromium 156 here is an embedded build (an Electron app's browser view), not desktop Chrome.
<!-- browser-checks:end -->

## Licence

MIT. See [LICENSE](LICENSE).
