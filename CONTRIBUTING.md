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

## Licence

By contributing you agree that your contribution is licensed under the [MIT licence](./LICENSE).
