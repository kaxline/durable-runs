import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { createRuns, defineRun } from '../src/engine'
import { createLockTable } from '../src/locks'
import { useRun, useRuns } from '../src/react'
import { memoryStore } from '../src/stores/memory'

describe('react hooks', () => {
  test('read the snapshot, filtered, and subscribers hear about changes', async () => {
    const runs = createRuns({
      store: memoryStore(),
      definitions: [defineRun({ kind: 'plain', version: 1, run: async () => 1 })],
      bus: null,
      locks: createLockTable().locksFor('tab'),
    })
    let heard = 0
    runs.subscribe(() => {
      heard += 1
    })
    const { id } = await runs.start('plain', {}, { subjects: ['seed'] })
    await runs.wait(id)
    await runs.settled()
    expect(heard).toBeGreaterThan(0)

    function Reader() {
      const bySubject = useRuns(runs, { subject: 'seed' })
      const live = useRuns(runs, { live: true })
      const one = useRun(runs, id)
      return `${bySubject.length}/${live.length}/${one?.status}`
    }
    expect(renderToString(createElement(Reader))).toContain('1/0/completed')
  })
})
