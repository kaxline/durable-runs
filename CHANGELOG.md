# Changelog

Versions follow [semver](https://semver.org/). Before 1.0, a minor version may break the API or the
journal format; each such change is listed here with what to do about it.

## Unreleased

### Added

- `matchesFilter(run, filter)` and `pruneCutoff(run, { terminal, failed })`: the list filter and the
  prune rule every store applies, for store authors to reuse.
- `WAITING_FOR_ANSWER` (`'answer'`), `WAITING_FOR_LOCKS` (`'locks'`) and the `WaitingFor` type.
  `RunRow.waitingFor` is typed with them. Only `retry()` ends either wait.
- `storeContract`'s prune check covers `stopped` runs (terminal cutoff), `interrupted` runs (failed
  cutoff) and checks that a pruned run's steps go with it.

### Changed

- `createRuns` throws when a resource is named `answer` or `locks`. A run waiting on such a resource
  could never be resumed by a sweep or a nudge. Rename the resource.
- `dismiss` takes the run's lock and does nothing while another tab holds it. A dismiss could
  land between another tab's `retry()` read and claim, and that retry then did nothing.
- A refresh of `snapshot` whose `store.list` throws emits `restore.failed`, and stops rerunning
  once the engine is closed, as a sweep does. Subscribers are still told, so `wait` resolves even
  while `list` fails; before, it hung.
- `wait` rejects when the store's `get` throws, instead of staying pending until a later change.

## 0.0.1

The first release, published from the package as it stood when it moved to this repository. Entry
points: `.` (`defineRun`, `createRuns`, value encoding, locks, types), `./memory`, `./dexie`,
`./react` and `./testing` (`storeContract`, `crashMatrix`, `EffectLedger`). ESM only, with type
declarations. `dexie` `^4.4.6` and `react` `^19.0.0` are optional peer dependencies.
