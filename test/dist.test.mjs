// Runs under `node --test` against the built package, not under Bun: Node's ESM resolver is the
// strict one, and a consumer importing the package in Vitest's Node mode, Jest or SSR uses it.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

const dist = new URL('../dist/', import.meta.url)

test('every entry loads under Node ESM with no DOM', async () => {
  const main = await import('../dist/index.js')
  for (const name of [
    'createRuns',
    'defineRun',
    'encodeValue',
    'decodeValue',
    'RunValueError',
    'createLockTable',
    'webLocks',
    'isLive',
    'LIVE_STATUSES',
  ])
    assert.ok(name in main, name)
  assert.ok('memoryStore' in (await import('../dist/memory.js')))
  assert.ok('dexieStore' in (await import('../dist/dexie.js')))
  for (const name of ['useRuns', 'useRun']) assert.ok(name in (await import('../dist/react.js')), name)
  for (const name of ['storeContract', 'crashMatrix', 'EffectLedger'])
    assert.ok(name in (await import('../dist/testing.js')), name)
})

test('a value refused through the memory store is the main entry’s RunValueError', async () => {
  const { createRuns, defineRun, createLockTable, RunValueError } = await import('../dist/index.js')
  const { memoryStore } = await import('../dist/memory.js')
  const runs = createRuns({
    store: memoryStore(),
    definitions: [defineRun({ kind: 'plain', version: 1, run: async () => 1 })],
    bus: null,
    locks: createLockTable().locksFor('tab'),
  })
  await assert.rejects(runs.start('plain', { fn: () => 1 }), (error) => error instanceof RunValueError)
  runs.close()
})

test('the engine and the value encoding are built once, shared by every entry', () => {
  const sources = readdirSync(dist)
    .filter((name) => name.endsWith('.js'))
    .map((name) => readFileSync(new URL(name, dist), 'utf8'))
  for (const marker of ['var RunValueError = class', 'var Runs = class', 'function memoryStore(']) {
    const copies = sources.filter((text) => text.includes(marker)).length
    assert.equal(copies, 1, `${marker} appears in ${copies} files`)
  }
})

test('the testing entry drives the shared engine over the memory entry’s store', async () => {
  const { crashMatrix, EffectLedger } = await import('../dist/testing.js')
  const { defineRun } = await import('../dist/index.js')
  const { memoryStore } = await import('../dist/memory.js')
  const cases = await crashMatrix({
    definition: (ledger) =>
      defineRun({
        kind: 'two-step',
        version: 1,
        async run(ctx) {
          await ctx.step('read', { onResume: 'repeat' }, (step) => ledger.hit('read', step.key))
          return ctx.step('send', {
            onResume: { reconcile: async () => (ledger.happened('send') ? { happened: true, result: 'sent' } : { happened: false }) },
          }, (step) => {
            ledger.hit('send', step.key)
            return 'sent'
          })
        },
      }),
    input: {},
    exactlyOnce: ['send'],
    makeStore: memoryStore,
  })
  assert.ok(cases.length > 0)
  assert.ok(new EffectLedger())
})
