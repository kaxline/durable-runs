# Contributing

## Sign off your commits

Contributions are accepted under the [Developer Certificate of Origin](https://developercertificate.org/).
Each commit carries a `Signed-off-by` line with your name and email, which `git commit -s` adds.
There is no CLA.

## Pull requests

Open pull requests against `main`. Before opening one, run:

```sh
bun install
bun run check
bun run check:package
```

`check` runs the type check and the Bun tests, the README's code samples included.
`check:package` builds `dist` and checks it under Node, with publint and Are the Types Wrong.
CI runs both.

A change to the engine's resume behaviour needs a test in `test/engine.test.ts` and should keep the
crash matrix in `test/stores.test.ts` passing on every store. A change that depends on browser
behaviour (locks, tabs, storage) should say which of the checks in
[`examples/checks`](./examples/checks) you ran, in which browsers. A change to `RunStore` or the row
shapes is a breaking change for anyone with their own store or with journals already in browsers,
so open an issue first.

## Releasing

Run `bun run release` from a clean checkout of `main`. It sets the next patch version in every
tracked `package.json`, renames the changelog's `## Unreleased` heading to that version, commits
`Release <version>`, pushes `main` and waits for CI. When CI passes it pushes the tag `v<version>`,
waits for the Release workflow to publish to npm, checks npm for the new version and creates a
GitHub release whose notes are the changelog section. It asks before pushing anything.

`bun run release minor` or `major` increments that part instead, and `bun run release 0.3.0` sets
the version outright. `--dry-run` runs the checks and prints the plan without changing anything,
and `--yes` skips the question.

A version in `package.json` with no tag counts as unreleased. With no argument the script releases
that version without bumping it again, so after a CI failure, fix `main` and run it again.

The Release workflow publishes through npm trusted publishing, which needs a trusted publisher for
this repository and `release.yml` set on the package's npmjs.com settings.

## Licence

By contributing you agree that your contribution is licensed under the [MIT licence](./LICENSE).
