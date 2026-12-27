import { describe, expect, test } from 'bun:test'
import { webLocks } from '../src/locks'

type Request = { name: string; grant: () => void }

/** The parts of the browser's LockManager that `webLocks` uses. Bun has none. */
function stubManager() {
  const held = new Set<string>()
  const queue: Request[] = []

  const request = (name: string, options: LockOptions, callback: (lock: Lock | null) => unknown) =>
    new Promise<unknown>((resolve, reject) => {
      const grant = () => {
        held.add(name)
        Promise.resolve(callback({ name, mode: 'exclusive' }))
          .then(resolve, reject)
          .finally(() => {
            held.delete(name)
            const next = queue.findIndex((waiting) => waiting.name === name)
            if (next >= 0) queue.splice(next, 1)[0]!.grant()
          })
      }
      if (!held.has(name)) return grant()
      if (options.ifAvailable) return resolve(callback(null))
      const waiting = { name, grant }
      queue.push(waiting)
      options.signal?.addEventListener('abort', () => {
        queue.splice(queue.indexOf(waiting), 1)
        reject(new DOMException('The request was aborted', 'AbortError'))
      })
    })
  const query = async () => ({ held: [...held].map((name) => ({ name })), pending: [] })
  return { request, query } as unknown as LockManager
}

describe('webLocks', () => {
  const signal = () => new AbortController().signal

  test('tryHold takes a free lock, refuses a held one, and names what is held', async () => {
    const locks = webLocks(stubManager())
    expect(locks.exclusive).toBe(true)
    const held = await locks.tryHold('a')
    expect(held).not.toBeNull()
    expect(await locks.tryHold('a')).toBeNull()
    expect([...(await locks.heldNames())]).toEqual(['a'])
  })

  test('release hands the lock to the one waiting', async () => {
    const locks = webLocks(stubManager())
    const first = await locks.tryHold('a')
    let granted = false
    const waiting = locks.wait('a', signal()).then((held) => {
      granted = true
      return held
    })
    await Bun.sleep(1)
    expect(granted).toBe(false)
    first!.release()
    const second = await waiting
    expect(second).not.toBeNull()
    expect(await locks.tryHold('a')).toBeNull()
  })

  test('an aborted wait resolves null and leaves the lock with its holder', async () => {
    const locks = webLocks(stubManager())
    await locks.tryHold('a')
    const abort = new AbortController()
    const waiting = locks.wait('a', abort.signal)
    abort.abort()
    expect(await waiting).toBeNull()
    expect([...(await locks.heldNames())]).toEqual(['a'])
  })

  test('any other failure of the request rejects', async () => {
    const manager = { request: async () => Promise.reject(new Error('denied')) } as unknown as LockManager
    await expect(webLocks(manager).tryHold('a')).rejects.toThrow('denied')
  })
})
