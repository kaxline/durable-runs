# Changelog

Versions follow [semver](https://semver.org/). Before 1.0, a minor version may break the API or the
journal format; each such change is listed here with what to do about it.

## Unreleased

### Fixed

- `list({ scope: undefined })` returned the runs of every scope. An undefined `scope` now means the
  current one, as leaving it out does. A `scope` with a value still replaces the current one.

### Added

- `storeContract` checks that `prune` removes a pruned run's blobs and keeps a live run's.

## 0.0.4

### Added

- `plan(input, results)` on `defineRun`: the run's steps in order, worked out by the executing host
  as an execution starts and as each step completes, and written on the row as `RunRow.plan`
  (`PlanEntry[]`). Views carry it, so a progress screen can list the steps still to come. No store
  migration: stores keep the row as JSON.
- Events `step.unplanned`, when a run starts a step its plan doesn't list, and `plan.failed`, when
  the plan function throws, returns something other than a list of entries, or takes longer than
  `planTimeoutMs` (a new `createRuns` option, default 1000).
- The `PlanEntry` type.

## 0.0.3

### Fixed

- A crash while a stopped step was cleaning up after the abort left the run `running`, so the next
  host carried the work on. `stop()` now writes `stopRequestedAt` on the run before it aborts, and
  a run resumed with it set ends `stopped` without running its function again. A stop sent to
  another tab is written by that tab. `stop()` now resolves after that write.
- A `report()` made before a snapshot refresh had read the run reached subscribers with no view to
  show it on, and was lost if its step ended before the next refresh. A refresh whose read predated
  the run also dropped the run's view until the refresh after it. The snapshot now carries every
  run executing here from its first step.

### Added

- `RunRow.stopRequestedAt`. Stores keep it with the rest of the row; no migration.

## 0.0.2

### Added

- `durable-runs/sqlite`: `sqliteStore(db, { prefix })` on a handle from better-sqlite3, `node:sqlite`
  or `bun:sqlite`. It replaces the test-only store.
- The store contract, the crash matrix and a test that kills a process mid-step now run under Node
  in `check:package`.
- `matchesFilter(run, filter)` and `pruneCutoff(run, { terminal, failed })`: the list filter and the
  prune rule every store applies, for store authors to reuse.
- `WAITING_FOR_ANSWER` (`'answer'`), `WAITING_FOR_LOCKS` (`'locks'`) and the `WaitingFor` type.
  `RunRow.waitingFor` is typed with them. Only `retry()` ends the `answer` wait; the `locks` wait
  also ends on a sweep by a host whose locks are exclusive.
- Live run views (`snapshot()`, `list()`) carry `steps`, a `StepSummary` per step (`key`, `status`,
  `attempt`, `startedAt`, `finishedAt`, `error`) in the order they started. A progress screen no
  longer needs `get` for each live run. Runs executing in this host read them from memory; other
  live runs cost one `store.get` each per refresh. Ended runs carry none.
- `scope.report(detail)` in a step body sets `progress` on the run's view in the executing host and
  tells subscribers, without touching the store or the bus. It clears when the step ends.
- `storeContract`'s prune check covers `stopped` runs (terminal cutoff), `interrupted` runs (failed
  cutoff) and checks that a pruned run's steps go with it.

### Changed

- `createRuns` throws when a resource is named `answer` or `locks`. A run waiting on such a resource
  could not be told apart from one parked for a reconcile or for locks. Rename the resource.
- `dismiss` takes the run's lock and does nothing while another tab holds it. A dismiss could
  land between another tab's `retry()` read and claim, and that retry then did nothing.
- A refresh of `snapshot` whose `store.list` throws emits `restore.failed`, and stops rerunning
  once the engine is closed, as a sweep does. Subscribers are still told, so `wait` resolves even
  while `list` fails; before, it hung.
- `wait` checks the run on refreshes only, so a `report` doesn't make it read the store.
- `useRun` selects its run inside `getSnapshot`, so a change that leaves that run's view object
  alone, such as another run's `report`, doesn't render it again.
- `wait` rejects when the store's `get` throws, instead of staying pending until a later change.
- A run parked as `waiting` for `locks` now resumes on a sweep by a host whose locks are exclusive.
  Before, nothing but `abandon` ended it.
- The default bus no longer keeps a Node process alive.
- README: a section on Node and other process hosts, and `sweep()` in the list of methods.

## 0.0.1

The first release, published from the package as it stood when it moved to this repository. Entry
points: `.` (`defineRun`, `createRuns`, value encoding, locks, types), `./memory`, `./dexie`,
`./react` and `./testing` (`storeContract`, `crashMatrix`, `EffectLedger`). ESM only, with type
declarations. `dexie` `^4.4.6` and `react` `^19.0.0` are optional peer dependencies.
