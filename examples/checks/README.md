# Browser checks

This page runs one run kind against the real IndexedDB store and Web Locks, so the behaviours in
the main README's [Browser limits](../../README.md#browser-limits) can be checked by hand in any
browser. Start it from the repository root:

```sh
bun install
bun run dev:checks
```

and open <http://localhost:5391/>. The run has three steps: `wait` takes 10 seconds and is
`'repeat'`; `record` appends an entry to a ledger in `localStorage` (the effect), then takes 5
seconds, and its `reconcile` answers `happened` when the ledger has an entry for the run; `verify`
hashes the input file and compares it with the hash taken at start.

The runs table shows each run's status, current step, attempt, `heldBy` and ledger count. The
attempt log under it records every step attempt with the tab that made it and whether that tab was
visible, and every `pagehide`; it is shared by all tabs of the origin. **Clear ledger and log**
empties both. Each tab shows a short random id at the top, which is the name the log uses for it.

Bun's dev server keeps a WebSocket open for hot reload, which keeps a page out of the back/forward
cache in most browsers. For the bfcache check, serve a static build instead:

```sh
bun build examples/checks/index.html --outdir /tmp/runs-checks
cd /tmp/runs-checks
python3 -m http.server 5392
```

and use <http://localhost:5392/index.html>, with any other page as the place to navigate away to.

## The checks

Record the browser's name and version and the date with each result, and what you saw when it
doesn't match the expected outcome.

1. **Close the only tab during `wait`.** Start a run, and within 10 seconds close the tab. Open the
   page again. Expected: the run resumes at `wait` attempt 2 and completes.
2. **Two tabs, close the holder during `wait`.** Open the page in two tabs. Start a run in the
   first; the second shows `heldBy: other-tab`. Switch to a third tab or window so the second tab
   is hidden, then close the first. Expected: the log shows the second tab starting `wait` attempt
   2 within a second, with `(hidden)` beside it.
3. **Close the tab during `record`.** Start a run, wait until the step column shows `record` (10 to
   15 seconds after start), and close the tab. Reopen. Expected: the log shows
   `reconcile: happened`, and the run completes with a ledger count of 1.
4. **Navigate away during `wait` and come back (bfcache).** On the static build, start a run,
   navigate to another page within 10 seconds, then press Back. Expected: `pageshow persisted=true`
   in the events if the browser cached the page; either way, exactly one tab executes the run
   afterwards and it ends with a ledger count of 1.
5. **Freeze the holding tab while a second tab is open.** In Chromium, open `chrome://discards`,
   start a run in one tab with a second tab of the page open, and use the Freeze action on the
   holder during `wait`. Record what the second tab's `heldBy` shows and whether it takes the run
   over. Then unfreeze and record what the first tab does.
6. **Sleep the machine during `wait`, then wake it.** Expected: the step completes, or the run
   ends `failed` with an error; it isn't left `running` with `heldBy: none` while the tab is open.
7. **A `File` input after a resume.** Start a run with **Start** and a file of your own, and close
   the tab during `wait`. Reopen. Expected: the output shows the file's name and size and
   `sameBytes: true`.

## A Node host

`node-sleep.mjs` runs a 30-second step over a SQLite file in a temporary folder, in one Node
process. It needs a Node with `node:sqlite`. From the repository root:

```sh
bun run check:sleep
```

Put the machine to sleep when it says so, and wake it after 30 seconds or more. The script notices
the gap, calls `runs.sweep()` as a host does on wake, and waits for the run to end. Expected:
`PASS`, with `wait` and `record` both at attempt 1 and one effect. It prints `NOT CHECKED` when the
machine didn't sleep during the run. Record the version line it prints in the table under
[Node and other process hosts](../../README.md#node-and-other-process-hosts).
