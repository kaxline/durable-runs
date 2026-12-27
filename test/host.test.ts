// What the engine takes from its host: the page's visibility, the clock and the default bus.
import { describe, expect, test } from 'bun:test'
import { createRuns, defineRun, type CreateRunsOptions } from '../src/engine'
import { createLockTable } from '../src/locks'
import { memoryStore } from '../src/stores/memory'
import type { RunStore } from '../src/types'
import { inStep, until } from './fixtures'

const HOUR_MS = 60 * 60 * 1000

function engine(overrides: Partial<CreateRunsOptions>) {
  return createRuns({
    store: memoryStore(),
    definitions: [],
    bus: null,
    locks: createLockTable().locksFor('tab'),
    ...overrides,
  })
}

describe('visibility', () => {
  test('a page that becomes visible sweeps, one that hides doesn’t, and close stops listening', async () => {
    const page = Object.assign(new EventTarget(), { visibilityState: 'visible' })
    const show = (state: 'visible' | 'hidden') => {
      page.visibilityState = state
      page.dispatchEvent(new Event('visibilitychange'))
    }
    const base = memoryStore()
    let sweeps = 0
    const store: RunStore = {
      ...base,
      // Only a sweep lists live runs here.
      list: (filter) => {
        if (filter.live) sweeps += 1
        return base.list(filter)
      },
    }
    const before = Object.getOwnPropertyDescriptor(globalThis, 'document')
    Object.defineProperty(globalThis, 'document', { value: page, configurable: true })
    try {
      const runs = engine({ store })
      await runs.settled()
      expect(sweeps).toBe(1)
      show('hidden')
      await runs.settled()
      expect(sweeps).toBe(1)
      show('visible')
      await runs.settled()
      expect(sweeps).toBe(2)

      let listening = 0
      const remove = page.removeEventListener.bind(page)
      page.removeEventListener = (...args: Parameters<typeof remove>) => {
        listening -= 1
        remove(...args)
      }
      runs.close()
      expect(listening).toBe(-1)
    } finally {
      if (before) Object.defineProperty(globalThis, 'document', before)
      else delete (globalThis as { document?: unknown }).document
    }
  })
})

describe('pruning', () => {
  test('sweeps prune at most once an hour, with a day’s cutoff for finished runs and a week’s for failed', async () => {
    let time = 1000 * HOUR_MS
    const cutoffs: { terminal: number; failed: number }[] = []
    const store: RunStore = { ...memoryStore(), prune: async (before) => void cutoffs.push(before) }
    const runs = engine({ store, now: () => time })
    await runs.settled()
    expect(cutoffs).toEqual([{ terminal: time - 24 * HOUR_MS, failed: time - 7 * 24 * HOUR_MS }])

    time += HOUR_MS - 1
    await runs.sweep()
    expect(cutoffs).toHaveLength(1)

    time += 1
    await runs.sweep()
    expect(cutoffs).toHaveLength(2)
    runs.close()
  })
})

describe('the default bus', () => {
  test('carries changes and stops between hosts of one namespace', async () => {
    const store = memoryStore()
    const table = createLockTable()
    const release = Promise.withResolvers<void>()
    const definition = defineRun({
      kind: 'held',
      version: 1,
      run: (ctx) => ctx.step('work', { onResume: 'repeat' }, () => release.promise),
    })
    const common = { store, definitions: [definition], bus: undefined, namespace: crypto.randomUUID() }
    const owner = engine({ ...common, locks: table.locksFor('owner') })
    const other = engine({ ...common, locks: table.locksFor('other') })
    await other.settled()

    const { id } = await owner.start('held', {})
    await inStep(store, id, 'work')
    await until(
      () => other.snapshot().find((run) => run.id === id),
      (run) => run?.heldBy === 'other-tab',
      'the other host to hear of the run',
    )

    await other.stop(id)
    await until(() => store.get(id), (found) => found?.run.stopRequestedAt, 'the holder to hear the stop')
    release.resolve()
    await owner.settled()
    expect((await store.get(id))?.run.status).toBe('stopped')
    owner.close()
    other.close()
  })
})
