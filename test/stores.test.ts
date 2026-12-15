import { afterAll, describe, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { dexieStore } from '../src/stores/dexie'
import { memoryStore } from '../src/stores/memory'
import { crashMatrix, storeContract, type StorePair } from '../src/testing'
import type { RunStore } from '../src/types'
import { Database } from 'bun:sqlite'
import { sqliteStore } from '../src/stores/sqlite'
import { threeStepRun } from './fixtures'

const dir = mkdtempSync(join(tmpdir(), 'runs-store-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

let counter = 0
const connections: Database[] = []

/** One connection per handle, as two processes would have. */
function connect(path: string): Database {
  const db = new Database(path)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA busy_timeout = 2000')
  connections.push(db)
  return db
}
const opened: RunStore[] = []

async function pairOf(a: RunStore, b: RunStore): Promise<StorePair> {
  await a.open()
  await b.open()
  opened.push(a, b)
  return { a, b }
}

const backends: Record<string, () => Promise<StorePair>> = {
  memory: async () => {
    const store = memoryStore()
    return pairOf(store, store)
  },
  dexie: async () => {
    const indexedDB = new IDBFactory()
    const options = { name: `runs-${(counter += 1)}`, indexedDB, IDBKeyRange }
    return pairOf(dexieStore(options), dexieStore(options))
  },
  'sqlite on bun:sqlite': async () => {
    const path = join(dir, `runs-${(counter += 1)}.db`)
    const first = sqliteStore(connect(path))
    await first.open()
    return pairOf(first, sqliteStore(connect(path)))
  },
}

afterAll(() => {
  for (const store of opened) store.close?.()
  for (const db of connections) db.close()
})

for (const [name, makePair] of Object.entries(backends)) {
  describe(`${name} store`, () => {
    for (const check of storeContract) {
      test(check.name, async () => check.run(await makePair()))
    }

    test('the crash matrix passes over it', async () => {
      const cases = await crashMatrix({
        ...threeStepRun,
        makeStore: async () => (await makePair()).a,
      })
      if (cases.length < 10) throw new Error(`Only ${cases.length} cases`)
    }, 60_000)
  })
}
