// Sleeps the machine during a step of a Node host and says how the run ended. Run it with
// `bun run check:sleep`; README.md beside this file says what to do and what to record.
import { mkdtempSync, rmSync } from 'node:fs'
import { release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { createLockTable, createRuns, defineRun } from '../../dist/index.js'
import { sqliteStore } from '../../dist/sqlite.js'

const STEP_TICKS = 30
/** Ticks, not time: only seconds the process is awake count towards giving up. */
const GIVE_UP_TICKS = 60
/** A one-second tick that took this long means the process wasn't running. */
const GAP_MS = 5000

const dir = mkdtempSync(join(tmpdir(), 'runs-sleep-'))
const db = new DatabaseSync(join(dir, 'runs.db'))
db.exec('PRAGMA journal_mode = WAL')
db.exec('PRAGMA synchronous = NORMAL')

const effects = []
let sleptMs = 0

const runs = createRuns({
  store: sqliteStore(db),
  bus: null,
  locks: createLockTable().locksFor('main'),
  onEvent: (event) => console.log(`event: ${event.type}${event.error ? ` ${event.error}` : ''}`),
  definitions: [
    defineRun({
      kind: 'sleeps',
      version: 1,
      async run(ctx) {
        await ctx.step('wait', { onResume: 'repeat' }, async (step) => {
          for (let tick = 0; tick < STEP_TICKS; tick += 1) await sleep(1000, undefined, { signal: step.signal })
        })
        await ctx.step('record', { onResume: 'stop' }, (step) => {
          effects.push(step.key)
        })
      },
    }),
  ],
})

const { id } = await runs.start('sleeps', {})
console.log(`The step runs for ${STEP_TICKS} seconds. Put the machine to sleep now, and wake it after 30 seconds or more.`)

let found = await runs.get(id)
for (let tick = 0; tick < GIVE_UP_TICKS && ['pending', 'running'].includes(found.run.status); tick += 1) {
  const before = Date.now()
  await sleep(1000)
  const gap = Date.now() - before
  if (gap >= GAP_MS) {
    sleptMs += gap
    console.log(`Awake again after ${Math.round(gap / 1000)} seconds; sweeping, as a host does on wake.`)
    await runs.sweep()
  }
  found = await runs.get(id)
}

const [view] = await runs.list({ kind: 'sleeps' })
const attempts = Object.fromEntries(found.steps.map((step) => [step.key, step.attempt]))
runs.close()
db.close()
rmSync(dir, { recursive: true, force: true })

console.log({ status: found.run.status, error: found.run.error ?? null, attempts, effects: effects.length, heldBy: view?.heldBy })
console.log(`Node ${process.version}, ${process.platform} ${release()}, ${new Date().toISOString().slice(0, 10)}`)

if (sleptMs === 0) {
  console.log('NOT CHECKED: the machine didn’t sleep during the run.')
  process.exit(2)
}
const passed = found.run.status === 'completed' && attempts.wait === 1 && attempts.record === 1 && effects.length === 1
console.log(passed ? 'PASS' : 'FAIL')
process.exit(passed ? 0 : 1)
