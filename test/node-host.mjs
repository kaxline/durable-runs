// A host process for the kill test in node.test.mjs. `start` begins a run whose second step hangs
// on its first attempt; the test kills the process there. `resume` relaunches over the same file
// and prints how the run ended.
import { DatabaseSync } from 'node:sqlite'
import { createLockTable, createRuns, defineRun } from '../dist/index.js'
import { sqliteStore } from '../dist/sqlite.js'

const [mode, path] = process.argv.slice(2)

const db = new DatabaseSync(path)
db.exec('PRAGMA journal_mode = WAL')
db.exec('PRAGMA synchronous = NORMAL')

const definition = defineRun({
  kind: 'killable',
  version: 1,
  async run(ctx) {
    await ctx.step('first', { onResume: 'repeat' }, () => 'done')
    const slow = await ctx.step('slow', { onResume: 'repeat' }, async (step) => {
      console.log(`in slow, attempt ${step.attempt}: ${ctx.runId}`)
      if (step.attempt === 1) await new Promise(() => setInterval(() => {}, 1000))
      return step.attempt
    })
    return { slow }
  },
})

const runs = createRuns({
  store: sqliteStore(db),
  definitions: [definition],
  bus: null,
  // One process owns the file. Node without navigator.locks gets the same guarantee this way.
  locks: createLockTable().locksFor('main'),
})

if (mode === 'start') {
  await runs.start('killable', {})
} else {
  await runs.ready
  const [run] = await runs.list({ kind: 'killable' })
  const ended = await runs.wait(run.id, { ended: true })
  const found = await runs.get(run.id)
  console.log(`ended: ${JSON.stringify({ ...ended, output: await runs.output(run.id), steps: found.steps })}`)
  runs.close()
  db.close()
}
