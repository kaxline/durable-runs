import type { Held, RunLocks } from './types'

/**
 * The browser releases a Web Lock when its tab closes or crashes, which is what tells another tab
 * a run is orphaned. Each lock is held by a promise that lives until `release`.
 */
export function webLocks(manager: LockManager): RunLocks {
  const hold = (name: string, options: LockOptions) =>
    new Promise<Held | null>((resolve, reject) => {
      manager
        .request(name, options, (lock) => {
          if (!lock) {
            resolve(null)
            return undefined
          }
          return new Promise<void>((release) => resolve({ release }))
        })
        .catch((error: unknown) => {
          if ((error as { name?: string })?.name === 'AbortError') resolve(null)
          else reject(error)
        })
    })

  return {
    exclusive: true,
    tryHold: (name) => hold(name, { mode: 'exclusive', ifAvailable: true }),
    wait: (name, signal) => hold(name, { mode: 'exclusive', signal }),
    heldNames: async () => {
      const state = await manager.query()
      return new Set((state.held ?? []).flatMap((lock) => (lock.name ? [lock.name] : [])))
    },
  }
}

/**
 * A lock table in memory, with an owner per simulated tab. `kill` is what the browser does to a dead
 * tab's locks. Also the fallback where Web Locks are missing, which keeps one tab honest only.
 */
export function createLockTable(options: { exclusive?: boolean } = {}) {
  type Waiter = { owner: string; grant: (held: Held | null) => void }
  const holders = new Map<string, string>()
  const queues = new Map<string, Waiter[]>()

  const handFrom = (name: string, owner: string): Held => {
    let released = false
    return {
      release() {
        if (released) return
        released = true
        if (holders.get(name) === owner) next(name)
      },
    }
  }

  function next(name: string) {
    holders.delete(name)
    const waiter = queues.get(name)?.shift()
    if (!waiter) return
    holders.set(name, waiter.owner)
    waiter.grant(handFrom(name, waiter.owner))
  }

  return {
    locksFor(owner: string): RunLocks {
      return {
        exclusive: options.exclusive ?? true,
        tryHold: async (name) => {
          if (holders.has(name)) return null
          holders.set(name, owner)
          return handFrom(name, owner)
        },
        wait: (name, signal) =>
          new Promise((resolve) => {
            if (signal.aborted) return resolve(null)
            if (!holders.has(name)) {
              holders.set(name, owner)
              return resolve(handFrom(name, owner))
            }
            const waiter: Waiter = { owner, grant: resolve }
            queues.set(name, [...(queues.get(name) ?? []), waiter])
            signal.addEventListener('abort', () => {
              const queue = queues.get(name) ?? []
              if (!queue.includes(waiter)) return
              queues.set(name, queue.filter((entry) => entry !== waiter))
              resolve(null)
            })
          }),
        heldNames: async () => new Set(holders.keys()),
      }
    },
    /** Frees everything `owner` holds and drops what it queued for, as a tab's death does. */
    kill(owner: string) {
      for (const [name, queue] of queues) queues.set(name, queue.filter((entry) => entry.owner !== owner))
      for (const [name, holder] of [...holders]) if (holder === owner) next(name)
    },
  }
}
