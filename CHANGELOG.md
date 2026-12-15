# Changelog

Versions follow [semver](https://semver.org/). Before 1.0, a minor version may break the API or the
journal format; each such change is listed here with what to do about it.

## Unreleased

- A run parked as `waiting` for `locks` now resumes on a sweep by a host whose locks are exclusive.
  Before, nothing but `abandon` ended it.
- The default bus no longer keeps a Node process alive.
- README: a section on Node and other process hosts, and `sweep()` in the list of methods.

## 0.0.1

The first release, published from the package as it stood when it moved to this repository. Entry
points: `.` (`defineRun`, `createRuns`, value encoding, locks, types), `./memory`, `./dexie`,
`./react` and `./testing` (`storeContract`, `crashMatrix`, `EffectLedger`). ESM only, with type
declarations. `dexie` `^4.4.6` and `react` `^19.0.0` are optional peer dependencies.
