// The store promises and crash recovery under Node, against the built package: the host a desktop
// main process, a server or a CLI has. `bun test` covers the same ground under Bun.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, describe, test } from 'node:test'
import Database from 'better-sqlite3'
import { createRuns, defineRun } from '../dist/index.js'
import { memoryStore } from '../dist/memory.js'
import { sqliteStore } from '../dist/sqlite.js'
import { crashMatrix, storeContract } from '../dist/testing.js'

const dir = mkdtempSync(join(tmpdir(), 'runs-node-'))
const handles = []
after(() => {
  for (const db of handles) db.close()
  rmSync(dir, { recursive: true, force: true })
})

let counter = 0
const pragmas = (db) => {
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA busy_timeout = 2000')
  handles.push(db)
  return db
}

/** Two connections to one file, as two processes would have. */
const sqlitePair = (open) => async () => {
  const path = join(dir, `runs-${(counter += 1)}.db`)
  const a = sqliteStore(pragmas(open(path)))
  await a.open()
  const b = sqliteStore(pragmas(open(path)))
  await b.open()
  return { a, b }
}

const backends = {
  memory: async () => {
    const store = memoryStore()
    return { a: store, b: store }
  },
  'sqlite on node:sqlite': sqlitePair((path) => new DatabaseSync(path)),
  'sqlite on better-sqlite3': sqlitePair((path) => new Database(path)),
}

/** Read, send through reconcile, record: one step of each safe `onResume`. */
const threeSteps = {
  definition: (ledger) =>
    defineRun({
      kind: 'three-step',
      version: 1,
      async run(ctx, input) {
        const read = await ctx.step('read', { onResume: 'repeat' }, (step) => {
          ledger.hit('read', step.key)
          return `read ${input.name}`
        })
        const hash = await ctx.step(
          'send',
          {
            onResume: {
              reconcile: async (checkpoints) =>
                ledger.happened('send') ? { happened: true, result: checkpoints[0] ?? 'hash' } : { happened: false },
            },
          },
          async (step) => {
            ledger.hit('send', step.key)
            await step.checkpoint('hash')
            return 'hash'
          },
        )
        await ctx.step('record', { onResume: 'repeat' }, (step) => ledger.hit('record', step.key))
        return { read, hash }
      },
    }),
  input: { name: 'clip' },
  exactlyOnce: ['send'],
}

for (const [name, makePair] of Object.entries(backends)) {
  describe(`${name} store`, () => {
    for (const check of storeContract) test(check.name, async () => check.run(await makePair()))

    test('the crash matrix passes over it', async () => {
      const cases = await crashMatrix({ ...threeSteps, makeStore: async () => (await makePair()).a })
      assert.ok(cases.length >= 10, `only ${cases.length} cases`)
    })
  })
}

/** A `{ reconcile }` step on `createRuns`'s own locks and bus, whatever this Node release has. */
async function reconcileOnDefaults() {
  const events = []
  let sent = 0
  const runs = createRuns({
    store: memoryStore(),
    namespace: crypto.randomUUID(),
    onEvent: (event) => events.push(event.type),
    definitions: [
      defineRun({
        kind: 'sends',
        version: 1,
        run: (ctx) =>
          ctx.step('send', { onResume: { reconcile: async () => ({ happened: false }) } }, () => {
            sent += 1
            return 'sent'
          }),
      }),
    ],
  })
  const { id } = await runs.start('sends', {})
  const run = await runs.wait(id)
  await runs.settled()
  runs.close()
  return { run, sent, events }
}

test(
  'a reconcile step completes with default options where Node has navigator.locks',
  { skip: !globalThis.navigator?.locks },
  async () => {
    const { run, sent, events } = await reconcileOnDefaults()
    assert.equal(run.status, 'completed')
    assert.equal(sent, 1)
    assert.ok(!events.includes('locks.unavailable'))
  },
)

test('a reconcile step parks for locks with default options where Node has no navigator.locks', async () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true })
  try {
    const { run, sent, events } = await reconcileOnDefaults()
    assert.equal(run.status, 'waiting')
    assert.equal(run.waitingFor, 'locks')
    assert.equal(sent, 0)
    assert.ok(events.includes('locks.unavailable'))
  } finally {
    if (before) Object.defineProperty(globalThis, 'navigator', before)
    else delete globalThis.navigator
  }
})

/** Starts the child host and resolves with its stdout lines as they come. */
function host(mode, path) {
  const child = spawn(process.execPath, [new URL('./node-host.mjs', import.meta.url).pathname, mode, path], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const line = (prefix) =>
    new Promise((resolve, reject) => {
      const look = () => {
        const found = stdout.split('\n').find((text) => text.startsWith(prefix))
        if (found) resolve(found.slice(prefix.length).trim())
      }
      child.stdout.on('data', (chunk) => {
        stdout += chunk
        look()
      })
      child.on('exit', (code) => reject(new Error(`host exited ${code} before "${prefix}": ${stderr}`)))
    })
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  return { child, line, exited }
}

test('a process killed mid-step resumes that step on relaunch', async () => {
  const path = join(dir, 'killed.db')
  const first = host('start', path)
  const runId = await first.line('in slow, attempt 1:')
  first.child.kill('SIGKILL')
  assert.equal((await first.exited).signal, 'SIGKILL')

  const second = host('resume', path)
  const ended = JSON.parse(await second.line('ended:'))
  assert.equal((await second.exited).code, 0)
  assert.equal(ended.id, runId)
  assert.equal(ended.status, 'completed')
  assert.deepEqual(ended.output, { slow: 2 })
  const slow = ended.steps.find((step) => step.key === 'slow')
  assert.equal(slow.attempt, 2)
})
