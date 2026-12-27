import { describe, expect, test } from 'bun:test'
import { createRuns, defineRun, type CreateRunsOptions } from '../src/engine'
import { createLockTable } from '../src/locks'
import { memoryStore } from '../src/stores/memory'
import { crashMatrix, EffectLedger } from '../src/testing'
import type { OnResume, RunBus, RunBusMessage, RunChange, RunDefinition, RunEvent, RunStore } from '../src/types'
import { WAITING_FOR_ANSWER, WAITING_FOR_LOCKS } from '../src/types'
import { threeStepRun } from './fixtures'

const noRetry = { default: [], completed: [] }

function engine(definitions: RunDefinition[], overrides: Partial<CreateRunsOptions> = {}) {
  return createRuns({
    store: memoryStore(),
    definitions,
    bus: null,
    locks: createLockTable().locksFor('tab'),
    writeRetryMs: noRetry,
    ...overrides,
  })
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const once = (kind: string, body: RunDefinition['run'], version = 1) => defineRun({ kind, version, run: body })

describe('a run', () => {
  test('returns its output and journals each step', async () => {
    const runs = engine([
      once('two', async (ctx, input: { n: number }) => {
        const a = await ctx.step('a', { onResume: 'repeat' }, () => input.n + 1)
        return ctx.step('b', { onResume: 'repeat' }, () => a * 2)
      }),
    ])
    const { id } = await runs.start('two', { n: 1 })
    const end = await runs.wait(id)
    expect(end.status).toBe('completed')
    expect(await runs.output(id)).toBe(4)
    const found = await runs.get(id)
    expect(found?.steps.map((step) => [step.key, step.status])).toEqual([
      ['a', 'completed'],
      ['b', 'completed'],
    ])
  })

  test('a step key is the same on every attempt', async () => {
    const keys: string[] = []
    const runs = engine([
      once('flaky', async (ctx) =>
        ctx.step(
          'flaky',
          { onResume: 'repeat', retry: { attempts: 2, backoffMs: 1 } },
          (step) => {
            keys.push(step.key)
            if (step.attempt < 3) throw new Error('not yet')
            return step.attempt
          },
        ),
      ),
    ])
    const { id } = await runs.start('flaky', {})
    await runs.wait(id)
    expect(await runs.output(id)).toBe(3)
    expect(new Set(keys)).toEqual(new Set([`${id}:flaky`]))
    expect(keys).toHaveLength(3)
  })

  test('retry stops at `when` and fails the run, and Try again resumes from that step', async () => {
    let calls = 0
    let healed = false
    const before: string[] = []
    const runs = engine([
      once('fails', async (ctx) => {
        await ctx.step('first', { onResume: 'repeat' }, () => {
          before.push('first')
        })
        return ctx.step(
          'second',
          { onResume: 'repeat', retry: { attempts: 5, backoffMs: 1, when: () => false } },
          () => {
            calls += 1
            if (!healed) throw new Error('no')
            return 'ok'
          },
        )
      }),
    ])
    const { id } = await runs.start('fails', {})
    const failed = await runs.wait(id)
    expect(failed.status).toBe('failed')
    expect(failed.failedStep).toBe('second')
    expect(failed.error?.message).toBe('no')
    expect(calls).toBe(1)

    healed = true
    await runs.retry(id)
    await runs.settled()
    expect((await runs.get(id))?.run.status).toBe('completed')
    expect(before).toEqual(['first'])
    expect((await runs.get(id))?.run.error).toBeNull()
  })

  test('a throw outside a step fails the run', async () => {
    const runs = engine([
      once('throws', async () => {
        throw new Error('between steps')
      }),
    ])
    const { id } = await runs.start('throws', {})
    const end = await runs.wait(id)
    expect(end.status).toBe('failed')
    expect(end.failedStep).toBeNull()
  })

  test('a definition that swallows a halt can’t finish the run', async () => {
    const runs = engine(
      [
        once('swallows', async (ctx) => {
          await ctx.need('wallet').catch(() => {})
          return 'carried on'
        }),
      ],
      { resources: { wallet: () => null } },
    )
    const { id } = await runs.start('swallows', {})
    expect((await runs.wait(id)).status).toBe('waiting')
  })

  test('refuses a step key used twice in one run, as a failure', async () => {
    const runs = engine([
      once('twice', async (ctx) => {
        await ctx.step('same', { onResume: 'repeat' }, () => 1)
        await ctx.step('same', { onResume: 'repeat' }, () => 2)
      }),
    ])
    const { id } = await runs.start('twice', {})
    expect((await runs.wait(id)).error?.message).toContain('ran twice')
  })

  test('maxAgeMs reruns an old result on resume, and a fresh one is reused', async () => {
    let time = 1000
    let reads = 0
    const block = deferred()
    const definition = once('aged', async (ctx) => {
      await ctx.step('read', { onResume: 'repeat', maxAgeMs: 100 }, () => {
        reads += 1
      })
      await ctx.step('after', { onResume: 'repeat' }, () => block.promise)
    })
    const store = memoryStore()
    const table = createLockTable()
    const common = { store, bus: null, writeRetryMs: noRetry, now: () => time }
    const first = engine([definition], { ...common, locks: table.locksFor('first') })
    const { id } = await first.start('aged', {})
    while ((await store.get(id))?.run.currentStep?.key !== 'after') await Bun.sleep(1)
    first.close()
    table.kill('first')

    time += 50
    const second = engine([definition], { ...common, locks: table.locksFor('second') })
    await second.ready
    const afterAttempt = async () => (await store.get(id))?.steps.find((step) => step.key === 'after')?.attempt
    while ((await afterAttempt()) !== 2) await Bun.sleep(1)
    expect(reads).toBe(1)
    second.close()
    table.kill('second')

    time += 200
    const third = engine([definition], { ...common, locks: table.locksFor('third') })
    await third.ready
    while ((await afterAttempt()) !== 3) await Bun.sleep(1)
    block.resolve()
    await first.settled()
    await second.settled()
    await third.settled()
    expect(reads).toBe(2)
  })

  test('maxAgeMs leaves a result alone once a later step has finished on it', async () => {
    let time = 1000
    let reads = 0
    const block = deferred()
    const definition = once('aged', async (ctx) => {
      await ctx.step('read', { onResume: 'repeat', maxAgeMs: 100 }, () => {
        reads += 1
      })
      await ctx.step('middle', { onResume: 'repeat' }, () => 1)
      await ctx.step('after', { onResume: 'repeat' }, () => block.promise)
    })
    const store = memoryStore()
    const table = createLockTable()
    const common = { store, bus: null, writeRetryMs: noRetry, now: () => time }
    const first = engine([definition], { ...common, locks: table.locksFor('first') })
    const { id } = await first.start('aged', {})
    while ((await store.get(id))?.run.currentStep?.key !== 'after') await Bun.sleep(1)
    first.close()
    table.kill('first')
    time += 500
    block.resolve()
    const second = engine([definition], { ...common, locks: table.locksFor('second') })
    await second.settled()
    expect((await store.get(id))?.run.status).toBe('completed')
    expect(reads).toBe(1)
  })

  test('wait with ended sees a run through waiting', async () => {
    let wallet: string | null = null
    const runs = engine([once('needs', async (ctx) => ctx.need('wallet'))], {
      resources: { wallet: () => wallet },
    })
    const { id } = await runs.start('needs', {})
    const ended = runs.wait(id, { ended: true })
    await runs.wait(id)
    await runs.settled()
    wallet = '0xabc'
    await runs.nudge('wallet')
    expect((await ended).status).toBe('completed')
  })

  test('refuses an unknown kind and a bad input before anything runs', async () => {
    const runs = engine([once('plain', async () => 1)])
    await expect(runs.start('missing', {})).rejects.toThrow('No run kind')
    await expect(runs.start('plain', { fn: () => 1 })).rejects.toThrow('function')
    expect(await runs.list()).toHaveLength(0)
  })

  test('dedupeKey returns the live run instead of starting another', async () => {
    const block = deferred()
    let starts = 0
    const runs = engine([
      once('clip', async () => {
        starts += 1
        await block.promise
      }),
    ])
    const first = await runs.start('clip', {}, { dedupeKey: 'clip-1', subjects: ['clip-1'] })
    const second = await runs.start('clip', {}, { dedupeKey: 'clip-1' })
    expect(second.id).toBe(first.id)
    block.resolve()
    await runs.settled()
    expect(starts).toBe(1)
    expect((await runs.list({ subject: 'clip-1' })).map((run) => run.id)).toEqual([first.id])
  })

  test('redacted keys never reach the store, and a File survives a resume', async () => {
    const store = memoryStore()
    const block = deferred()
    const seen: string[] = []
    const definition = once('file', async (ctx, input: { file: File; token?: string }) => {
      seen.push(await input.file.text())
      expect(input.token).toBeUndefined()
      await ctx.step('wait', { onResume: 'repeat' }, () => block.promise)
    })
    const table = createLockTable()
    const first = engine([definition], {
      store,
      redactKeys: ['token'],
      locks: table.locksFor('first'),
    })
    const { id } = await first.start('file', { file: new File(['bytes'], 'a.txt'), token: 'secret' })
    while ((await store.get(id))?.run.status !== 'running') await Bun.sleep(1)
    expect(JSON.stringify(await store.get(id))).not.toContain('secret')
    first.close()
    table.kill('first')
    const second = engine([definition], { store, locks: table.locksFor('second') })
    block.resolve()
    await second.settled()
    await first.settled()
    expect(seen).toEqual(['bytes', 'bytes'])
  })
})

describe('onResume', () => {
  const crashAfterStart = (body: RunDefinition['run']) => {
    const store = memoryStore()
    const table = createLockTable()
    const definition = once('resumes', body)
    return { store, table, definition }
  }

  /** Leaves a run as a dead tab would: the step started, with nobody executing it. */
  async function orphan(definition: RunDefinition, store: RunStore, table: ReturnType<typeof createLockTable>) {
    const first = engine([definition], { store, locks: table.locksFor('first') })
    const { id } = await first.start(definition.kind, {})
    while (!(await store.get(id))?.steps.some((step) => step.status === 'started')) await Bun.sleep(1)
    first.close()
    table.kill('first')
    return id
  }

  test("'stop' interrupts a step that was cut off", async () => {
    const never = deferred<never>()
    let attempts = 0
    const { store, table, definition } = crashAfterStart(async (ctx) => {
      await ctx.step('charge', { onResume: 'stop' }, () => {
        attempts += 1
        return never.promise
      })
    })
    const id = await orphan(definition, store, table)
    const second = engine([definition], { store, locks: table.locksFor('second') })
    await second.ready
    const end = await second.wait(id)
    expect(end.status).toBe('interrupted')
    expect(attempts).toBe(1)
  })

  test('reconcile answering unknown parks the run and sends nothing; Try again asks again', async () => {
    const never = deferred<never>()
    let attempts = 0
    let answer: 'unknown' | true = 'unknown'
    const { store, table, definition } = crashAfterStart(async (ctx) =>
      ctx.step(
        'send',
        {
          onResume: {
            reconcile: async () => (answer === true ? { happened: true, result: 'found' } : { happened: 'unknown' }),
          },
        },
        () => {
          attempts += 1
          return never.promise
        },
      ),
    )
    const id = await orphan(definition, store, table)
    const second = engine([definition], { store, locks: table.locksFor('second') })
    await second.ready
    const parked = await second.wait(id)
    expect(parked.status).toBe('waiting')
    expect(parked.waitingFor).toBe(WAITING_FOR_ANSWER)
    expect(attempts).toBe(1)

    answer = true
    await second.retry(id)
    await second.settled()
    expect((await second.get(id))?.run.status).toBe('completed')
    expect(await second.output(id)).toBe('found')
    expect(attempts).toBe(1)
  })

  test('a thrown reconcile fails the run and never repeats the effect', async () => {
    const never = deferred<never>()
    let attempts = 0
    const { store, table, definition } = crashAfterStart(async (ctx) =>
      ctx.step(
        'send',
        {
          onResume: {
            reconcile: async () => {
              throw new Error('offline')
            },
          },
        },
        () => {
          attempts += 1
          return never.promise
        },
      ),
    )
    const id = await orphan(definition, store, table)
    const second = engine([definition], { store, locks: table.locksFor('second') })
    await second.ready
    expect((await second.wait(id)).status).toBe('failed')
    expect(attempts).toBe(1)
  })

  test('a thrown body goes through reconcile before a retry repeats it', async () => {
    const hits: string[] = []
    const runs = engine([
      once('lost-receipt', async (ctx) =>
        ctx.step(
          'send',
          {
            onResume: {
              reconcile: async (checkpoints) => {
                hits.push('reconcile')
                return checkpoints.length > 0 ? { happened: true, result: checkpoints[0] } : { happened: false }
              },
            },
            retry: { attempts: 3, backoffMs: 1 },
          },
          async (step) => {
            hits.push('send')
            await step.checkpoint('hash')
            throw new Error('receipt timed out')
          },
        ),
      ),
    ])
    const { id } = await runs.start('lost-receipt', {})
    const end = await runs.wait(id)
    expect(end.status).toBe('completed')
    expect(hits).toEqual(['send', 'reconcile'])
    expect(await runs.output(id)).toBe('hash')
  })

  test('checkpoints survive into the next attempt', async () => {
    const never = deferred<never>()
    const { store, table, definition } = crashAfterStart(async (ctx) =>
      ctx.step(
        'send',
        {
          onResume: {
            reconcile: async (checkpoints) => ({ happened: true, result: checkpoints }),
          },
        },
        async (step) => {
          await step.checkpoint({ hash: 1n })
          return never.promise
        },
      ),
    )
    const first = engine([definition], { store, locks: table.locksFor('first') })
    const { id } = await first.start(definition.kind, {})
    while (!(await store.get(id))?.steps[0]?.checkpoints.length) await Bun.sleep(1)
    first.close()
    table.kill('first')
    const second = engine([definition], { store, locks: table.locksFor('second') })
    await second.settled()
    expect(await second.output(id)).toEqual([{ hash: 1n }])
  })
})

describe('waiting', () => {
  test('need parks without a lock, and a nudge replays from the top', async () => {
    let wallet: string | null = null
    let reads = 0
    const table = createLockTable()
    const locks = table.locksFor('tab')
    const runs = engine(
      [
        once('needs', async (ctx) => {
          await ctx.step('read', { onResume: 'repeat' }, () => {
            reads += 1
          })
          return ctx.need<string>('wallet')
        }),
      ],
      { resources: { wallet: () => wallet }, locks },
    )
    const { id } = await runs.start('needs', {})
    const parked = await runs.wait(id)
    expect(parked.waitingFor).toBe('wallet')
    await runs.settled()
    expect(await locks.heldNames()).toEqual(new Set())

    await runs.nudge('wallet')
    await runs.settled()
    expect((await runs.get(id))?.run.status).toBe('waiting')

    wallet = '0xabc'
    await runs.nudge('wallet')
    await runs.settled()
    expect(await runs.output(id)).toBe('0xabc')
    expect(reads).toBe(1)
    expect((await runs.get(id))?.run.waitingFor).toBeNull()
  })

  test('a sweep resumes a waiting run whose resource has arrived', async () => {
    let wallet: string | null = null
    const runs = engine([once('needs', async (ctx) => ctx.need('wallet'))], {
      resources: { wallet: () => wallet },
    })
    const { id } = await runs.start('needs', {})
    await runs.wait(id)
    await runs.settled()
    wallet = '0xabc'
    await runs.sweep()
    await runs.settled()
    expect((await runs.get(id))?.run.status).toBe('completed')
  })

  test('abandon ends a waiting run as interrupted', async () => {
    const runs = engine([once('needs', async (ctx) => ctx.need('wallet'))], {
      resources: { wallet: () => null },
    })
    const { id } = await runs.start('needs', {})
    await runs.wait(id)
    await runs.settled()
    await runs.abandon(id)
    expect((await runs.get(id))?.run.status).toBe('interrupted')
  })
})

describe('resources', () => {
  test('a resource can’t take the name of a wait only retry() leaves', () => {
    // Journaled rows hold these strings, so they are part of the format.
    expect(WAITING_FOR_ANSWER).toBe('answer')
    expect(WAITING_FOR_LOCKS).toBe('locks')
    for (const name of [WAITING_FOR_ANSWER, WAITING_FOR_LOCKS]) {
      expect(() => engine([], { resources: { [name]: () => 'x' } })).toThrow(name)
    }
  })
})

describe('Dismiss', () => {
  test('sets dismissedAt on an ended run and leaves updatedAt', async () => {
    let clock = 1000
    const runs = engine([once('fails', async () => Promise.reject(new Error('no')))], { now: () => clock })
    const { id } = await runs.start('fails', {})
    await runs.wait(id)
    await runs.settled()
    const ended = (await runs.get(id))!.run
    clock = 5000
    await runs.dismiss(id)
    const after = (await runs.get(id))!.run
    expect(after.dismissedAt).toBe(5000)
    expect(after.updatedAt).toBe(ended.updatedAt)
    expect(after.status).toBe('failed')
  })

  test('does nothing while another owner holds the run’s lock', async () => {
    const table = createLockTable()
    const runs = engine([once('fails', async () => Promise.reject(new Error('no')))], {
      locks: table.locksFor('here'),
    })
    const { id } = await runs.start('fails', {})
    await runs.wait(id)
    await runs.settled()
    // Another tab between reading the run for Try again and claiming it.
    const held = await table.locksFor('other').tryHold(`runs:default:${id}`)
    expect(held).not.toBeNull()
    await runs.dismiss(id)
    expect((await runs.get(id))!.run.dismissedAt).toBeUndefined()
    held!.release()
    await runs.dismiss(id)
    expect((await runs.get(id))!.run.dismissedAt).toBeNumber()
  })
})

describe('Stop', () => {
  test('waits for the step in flight, keeps its result, and writes stopped', async () => {
    const release = deferred()
    let later = false
    const runs = engine([
      once('stops', async (ctx) => {
        await ctx.step('inflight', { onResume: 'repeat' }, async (step) => {
          await release.promise
          return step.signal.aborted
        })
        await ctx.step('later', { onResume: 'repeat' }, () => {
          later = true
        })
      }),
    ])
    const { id } = await runs.start('stops', {})
    while ((await runs.get(id))?.run.currentStep?.key !== 'inflight') await Bun.sleep(1)
    await runs.stop(id)
    expect((await runs.get(id))?.run.status).toBe('running')
    release.resolve()
    await runs.settled()
    const found = await runs.get(id)
    expect(found?.run.status).toBe('stopped')
    expect(found?.steps[0]?.status).toBe('completed')
    expect(later).toBe(false)
  })

  test('a step that aborts on the signal doesn’t count as failed', async () => {
    const runs = engine([
      once('aborts', async (ctx) =>
        ctx.step('wait', { onResume: 'repeat', retry: { attempts: 3, backoffMs: 1 } }, (step) =>
          new Promise((_resolve, reject) => {
            step.signal.addEventListener('abort', () => reject(new Error('aborted')))
          }),
        ),
      ),
    ])
    const { id } = await runs.start('aborts', {})
    while (!(await runs.get(id))?.run.currentStep) await Bun.sleep(1)
    await runs.stop(id)
    await runs.settled()
    expect((await runs.get(id))?.run.status).toBe('stopped')
  })

  test('stops a parked run directly', async () => {
    const runs = engine([once('needs', async (ctx) => ctx.need('wallet'))], {
      resources: { wallet: () => null },
    })
    const { id } = await runs.start('needs', {})
    await runs.wait(id)
    await runs.settled()
    await runs.stop(id)
    expect((await runs.get(id))?.run.status).toBe('stopped')
  })

  test('a crash during the stopped step’s cleanup ends the run stopped on the next host', async () => {
    const store = memoryStore()
    const table = createLockTable()
    let bodies = 0
    let later = false
    const definition = once('cleans-up', async (ctx) => {
      await ctx.step('work', { onResume: 'repeat' }, async (step) => {
        bodies += 1
        // The cleanup after the abort never finishes: the process dies during it.
        await new Promise(() => {})
        return step.attempt
      })
      await ctx.step('later', { onResume: 'repeat' }, () => {
        later = true
      })
    })
    const first = engine([definition], { store, locks: table.locksFor('first') })
    const { id } = await first.start('cleans-up', {})
    while ((await store.get(id))?.run.currentStep?.key !== 'work') await Bun.sleep(1)
    await first.stop(id)
    expect((await store.get(id))?.run.stopRequestedAt).toBeNumber()
    first.close()
    table.kill('first')

    const events: RunEvent[] = []
    const second = engine([definition], { store, locks: table.locksFor('second'), onEvent: (e) => events.push(e) })
    await second.settled()
    const found = await store.get(id)
    expect(found?.run.status).toBe('stopped')
    expect(found?.run.currentStep).toBeNull()
    expect(found?.steps.map((step) => [step.key, step.status])).toEqual([['work', 'started']])
    expect(bodies).toBe(1)
    expect(later).toBe(false)
    expect(events).toContainEqual({ type: 'run.finished', runId: id, status: 'stopped' })
    second.close()
  })

  test('a stop sent over the bus is recorded by the holder before it aborts', async () => {
    const store = memoryStore()
    const table = createLockTable()
    const hub = busHub()
    let aborted = false
    const definition = once('cleans-up', async (ctx) => {
      await ctx.step('work', { onResume: 'repeat' }, async (step) => {
        step.signal.addEventListener('abort', () => {
          aborted = true
        })
        await new Promise(() => {})
      })
    })
    const owner = engine([definition], { store, locks: table.locksFor('owner'), bus: hub.bus() })
    const other = engine([definition], { store, locks: table.locksFor('other'), bus: hub.bus() })
    const { id } = await owner.start('cleans-up', {})
    while ((await store.get(id))?.run.currentStep?.key !== 'work') await Bun.sleep(1)
    await other.stop(id)
    while (!aborted) await Bun.sleep(1)
    expect((await store.get(id))?.run.stopRequestedAt).toBeNumber()
    owner.close()
    other.close()
  })

  test('reaches a run held by another tab through the bus', async () => {
    const release = deferred()
    const store = memoryStore()
    const table = createLockTable()
    const hub = busHub()
    const definition = once('stops', async (ctx) => {
      await ctx.step('inflight', { onResume: 'repeat' }, () => release.promise)
      await ctx.step('later', { onResume: 'repeat' }, () => 1)
    })
    const owner = engine([definition], { store, locks: table.locksFor('owner'), bus: hub.bus() })
    const other = engine([definition], { store, locks: table.locksFor('other'), bus: hub.bus() })
    const { id } = await owner.start('stops', {})
    while (!(await store.get(id))?.run.currentStep) await Bun.sleep(1)
    await other.stop(id)
    release.resolve()
    await owner.settled()
    expect((await store.get(id))?.run.status).toBe('stopped')
    other.close()
  })
})

function busHub() {
  const members = new Set<{ listener?: (message: RunBusMessage) => void }>()
  return {
    bus(): RunBus {
      const member: { listener?: (message: RunBusMessage) => void } = {}
      members.add(member)
      return {
        post: (message) => {
          for (const other of members) if (other !== member) other.listener?.(message)
        },
        subscribe: (listener) => {
          member.listener = listener
          return () => {
            member.listener = undefined
          }
        },
      }
    },
  }
}

describe('tabs', () => {
  test('a stale claim ends the old execution without touching the run', async () => {
    const release = deferred()
    const store = memoryStore()
    const definition = once('stale', async (ctx) => {
      await ctx.step('slow', { onResume: 'repeat' }, () => release.promise)
      return 'old'
    })
    // Separate lock tables: the second engine gets in as a frozen tab's successor would.
    const first = engine([definition], { store, locks: createLockTable().locksFor('first') })
    const { id } = await first.start('stale', {})
    while (!(await store.get(id))?.run.currentStep) await Bun.sleep(1)

    const found = (await store.get(id))!
    expect(await store.claim(id, found.run.claim)).toBe(true)
    await store.write(id, found.run.claim + 1, { run: { status: 'stopped' } })
    release.resolve()
    await first.settled()
    const after = (await store.get(id))!
    expect(after.run.status).toBe('stopped')
    expect(after.steps[0]?.status).toBe('started')
  })

  test('a second tab takes a run over the moment its holder dies', async () => {
    const never = deferred<never>()
    const store = memoryStore()
    const table = createLockTable()
    let tab = 'first'
    const definition = once('takeover', async (ctx) => {
      await ctx.step('read', { onResume: 'repeat' }, () => (tab === 'first' ? never.promise : 'read'))
      return tab
    })
    const first = engine([definition], { store, locks: table.locksFor('first') })
    const { id } = await first.start('takeover', {})
    while (!(await store.get(id))?.run.currentStep) await Bun.sleep(1)

    const second = engine([definition], { store, locks: table.locksFor('second') })
    await second.ready
    expect((await second.list()).find((run) => run.id === id)?.heldBy).toBe('other-tab')
    expect((await first.list()).find((run) => run.id === id)?.heldBy).toBe('here')

    tab = 'second'
    first.close()
    table.kill('first')
    expect((await second.wait(id)).status).toBe('completed')
    expect(await second.output(id)).toBe('second')
  })

  test('a run with no holder shows as such', async () => {
    const store = memoryStore()
    const runs = engine([], { store })
    await runs.ready
    await store.create({
      format: 1, id: 'orphan', kind: 'gone', version: 1, status: 'running', claim: 0,
      scope: '', subjects: [], createdAt: 1, updatedAt: 1,
    })
    expect((await runs.list())[0]?.heldBy).toBe('none')
  })

  test('a run outside the scope is left alone', async () => {
    const store = memoryStore()
    let scope = 'one'
    let wallet: string | null = null
    const definition = once('scoped', async (ctx) => ctx.need('wallet'))
    const runs = engine([definition], {
      store,
      scope: () => scope,
      resources: { wallet: () => wallet },
    })
    const { id } = await runs.start('scoped', {})
    await runs.wait(id)
    await runs.settled()

    scope = 'two'
    wallet = '0xabc'
    await runs.sweep()
    await runs.nudge('wallet')
    await runs.settled()
    expect((await store.get(id))?.run.status).toBe('waiting')
    expect(await runs.list()).toHaveLength(0)

    scope = 'one'
    await runs.sweep()
    await runs.settled()
    expect((await store.get(id))?.run.status).toBe('completed')
  })

  test('list keeps to the current scope when the filter’s scope is undefined, and a named one replaces it', async () => {
    let scope = 'one'
    const runs = engine([once('scoped', async () => 1)], { scope: () => scope })
    const { id } = await runs.start('scoped', {})
    await runs.wait(id)
    await runs.settled()

    scope = 'two'
    expect(await runs.list({ scope: undefined })).toEqual([])
    expect((await runs.list({ scope: 'one' })).map((run) => run.id)).toEqual([id])
  })

  test('without exclusive locks a reconcile step parks instead of starting', async () => {
    let attempts = 0
    const events: RunEvent[] = []
    const runs = engine(
      [
        once('risky', async (ctx) =>
          ctx.step('send', { onResume: { reconcile: async () => ({ happened: false }) } }, () => {
            attempts += 1
          }),
        ),
      ],
      { locks: createLockTable({ exclusive: false }).locksFor('tab'), onEvent: (event) => events.push(event) },
    )
    const { id } = await runs.start('risky', {})
    const end = await runs.wait(id)
    expect(end.waitingFor).toBe(WAITING_FOR_LOCKS)
    expect(attempts).toBe(0)
    expect(events.map((event) => event.type)).toContain('locks.unavailable')
  })

  test('a run parked for locks resumes on a host whose locks are exclusive', async () => {
    let attempts = 0
    const store = memoryStore()
    const definition = once('risky', async (ctx) =>
      ctx.step('send', { onResume: { reconcile: async () => ({ happened: false }) } }, () => {
        attempts += 1
        return 'sent'
      }),
    )
    const first = engine([definition], { store, locks: createLockTable({ exclusive: false }).locksFor('tab') })
    const { id } = await first.start('risky', {})
    expect((await first.wait(id)).waitingFor).toBe(WAITING_FOR_LOCKS)
    first.close()

    const second = engine([definition], { store })
    await second.settled()
    const found = await store.get(id)
    expect(found?.run.status).toBe('completed')
    expect(found?.run.waitingFor).toBeNull()
    expect(attempts).toBe(1)
  })
})

describe('versions', () => {
  const seeded = async (version: number, store: RunStore) => {
    await store.create({
      format: 1, id: 'run', kind: 'versioned', version, status: 'running', claim: 0,
      scope: '', subjects: [], createdAt: 1, updatedAt: 1,
    })
  }

  test('an older run is interrupted without a migrate', async () => {
    const store = memoryStore()
    await seeded(1, store)
    const runs = engine([once('versioned', async () => 'ran', 2)], { store })
    await runs.settled()
    expect((await store.get('run'))?.run.status).toBe('interrupted')
  })

  test('migrate lets an older run finish on the new version', async () => {
    const store = memoryStore()
    await seeded(1, store)
    const definition = { ...once('versioned', async () => 'ran', 2), migrate: () => true }
    const runs = engine([definition], { store })
    await runs.settled()
    const found = await store.get('run')
    expect(found?.run.status).toBe('completed')
    expect(found?.run.version).toBe(2)
  })

  test('a newer run is left alone by an old bundle', async () => {
    const store = memoryStore()
    await seeded(3, store)
    const events: RunEvent[] = []
    const runs = engine([once('versioned', async () => 'ran', 2)], {
      store,
      onEvent: (event) => events.push(event),
    })
    await runs.settled()
    expect((await store.get('run'))?.run.status).toBe('running')
    expect(events.map((event) => event.type)).toContain('run.newer_version')
  })
})

describe('storage failures', () => {
  test('a store that won’t open falls back to memory and says so', async () => {
    const events: RunEvent[] = []
    const broken = { ...memoryStore(), durable: true, open: () => Promise.reject(new Error('blocked')) }
    const runs = engine([once('plain', async () => 1)], { store: broken, onEvent: (event) => events.push(event) })
    const { id } = await runs.start('plain', {})
    expect((await runs.wait(id)).status).toBe('completed')
    expect(events.map((event) => event.type)).toContain('store.unavailable')
  })

  test('a failed restore is reported', async () => {
    const events: RunEvent[] = []
    const broken = { ...memoryStore(), durable: true, list: () => Promise.reject(new Error('corrupt')) }
    const runs = engine([], { store: broken, onEvent: (event) => events.push(event) })
    await runs.ready
    expect(events.map((event) => event.type)).toContain('restore.failed')
  })

  test('a refresh that can’t list is reported, wait still resolves, and the next change refreshes', async () => {
    const events: RunEvent[] = []
    const inner = memoryStore()
    let failing = false
    const flaky: RunStore = {
      ...inner,
      list: (filter) => (failing ? Promise.reject(new Error('corrupt')) : inner.list(filter)),
    }
    const runs = engine([once('plain', async () => 1)], { store: flaky, onEvent: (event) => events.push(event) })
    await runs.ready
    failing = true
    const { id } = await runs.start('plain', {})
    expect((await runs.wait(id)).status).toBe('completed')
    await runs.settled()
    const failed = events.filter((event) => event.type === 'restore.failed')
    expect(failed.length).toBeGreaterThan(0)
    expect((failed[0]!.error as Error).message).toBe('corrupt')
    expect(runs.snapshot()).toEqual([])

    failing = false
    await runs.dismiss(id)
    await runs.settled()
    expect(runs.snapshot().map((run) => run.id)).toEqual([id])
  })

  test('wait rejects when the store can’t read the run', async () => {
    const inner = memoryStore()
    const broken: RunStore = { ...inner, get: () => Promise.reject(new Error('unreadable')) }
    const runs = engine([], { store: broken })
    await runs.ready
    await expect(runs.wait('any')).rejects.toThrow('unreadable')
  })

  test('the completed write retries for longer than the started write', async () => {
    const inner = memoryStore()
    let failures = 2
    const flaky: RunStore = {
      ...inner,
      durable: true,
      write: async (id, claim, change) => {
        if (change.step?.status === 'completed' && failures > 0) {
          failures -= 1
          throw new Error('busy')
        }
        return inner.write(id, claim, change)
      },
    }
    const runs = engine([once('steps', async (ctx) => ctx.step('a', { onResume: 'repeat' }, () => 1))], {
      store: flaky,
      writeRetryMs: { default: [], completed: [1, 1] },
    })
    const { id } = await runs.start('steps', {})
    expect((await runs.wait(id)).status).toBe('completed')
  })
})

describe('the crash matrix', () => {
  test('passes on a run with each safe onResume', async () => {
    const cases = await crashMatrix(threeStepRun)
    const labels = cases.map((entry) => entry.label)
    expect(labels).toContain('before send:started')
    expect(labels).toContain('after send:checkpoint')
    expect(labels).toContain('before send:completed')
    expect(labels).toContain('after run:completed')
  })

  test('catches a double effect', async () => {
    const naive = {
      ...threeStepRun,
      definition: (ledger: EffectLedger) =>
        defineRun({
          kind: 'naive',
          version: 1,
          run: async (ctx) =>
            ctx.step('send', { onResume: 'repeat' }, (step) => {
              ledger.hit('send', step.key)
            }),
        }),
    }
    await expect(crashMatrix(naive)).rejects.toThrow('send landed 2 times')
  })

  test('a stop step ends clean or interrupted, and its effect never repeats', async () => {
    const cases = await crashMatrix({
      definition: (ledger) =>
        defineRun({
          kind: 'stop-step',
          version: 1,
          run: async (ctx) =>
            ctx.step('send', { onResume: 'stop' }, (step) => {
              ledger.hit('send', step.key)
            }),
        }),
      input: {},
      exactlyOnce: ['send'],
      acceptEnd: (end) => end.run.status === 'interrupted',
    })
    expect(cases.length).toBeGreaterThan(0)
  })

  test('a reconcile that answers unknown ends waiting and never repeats', async () => {
    await crashMatrix({
      definition: (ledger) =>
        defineRun({
          kind: 'unknown-step',
          version: 1,
          run: async (ctx) =>
            ctx.step('send', { onResume: { reconcile: async () => ({ happened: 'unknown' }) } }, (step) => {
              ledger.hit('send', step.key)
            }),
        }),
      input: {},
      exactlyOnce: ['send'],
      acceptEnd: (end) => end.run.waitingFor === WAITING_FOR_ANSWER,
    })
  })
})

/** A store that counts the calls to each method, for showing what a view change costs. */
function counted(store: RunStore) {
  const calls = { get: 0, write: 0, list: 0 }
  const wrapped: RunStore = {
    ...store,
    durable: store.durable,
    open: () => store.open(),
    create: (run) => store.create(run),
    claim: (runId, expected) => store.claim(runId, expected),
    write: (runId, claim, change) => {
      calls.write += 1
      return store.write(runId, claim, change)
    },
    get: (runId) => {
      calls.get += 1
      return store.get(runId)
    },
    list: (filter) => {
      calls.list += 1
      return store.list(filter)
    },
    putBlob: (runId, blobId, blob) => store.putBlob(runId, blobId, blob),
    getBlob: (runId, blobId) => store.getBlob(runId, blobId),
    prune: (before) => store.prune(before),
  }
  return { store: wrapped, calls }
}

describe('progress views', () => {
  test('a subscriber sees a step go from started to completed without calling get', async () => {
    const release = deferred()
    const { store, calls } = counted(memoryStore())
    const runs = engine(
      [
        once('two', async (ctx) => {
          await ctx.step('a', { onResume: 'repeat' }, () => release.promise)
          await ctx.step('b', { onResume: 'repeat' }, () => 2)
        }),
      ],
      { store },
    )
    const seen: string[] = []
    let id = ''
    runs.subscribe(() => {
      const view = runs.snapshot().find((run) => run.id === id)
      const steps = view?.steps?.map((step) => `${step.key}:${step.status}`).join(',')
      if (steps !== undefined && seen.at(-1) !== steps) seen.push(steps)
    })
    ;({ id } = await runs.start('two', {}))
    while (!seen.includes('a:started')) await Bun.sleep(1)
    const getsBefore = calls.get
    release.resolve()
    await runs.settled()

    expect(seen).toContain('a:started')
    expect(seen).toContain('a:completed,b:completed')
    expect(seen.findIndex((steps) => steps.startsWith('a:completed'))).toBeGreaterThan(seen.indexOf('a:started'))
    expect(calls.get).toBe(getsBefore)
  })

  test('a step summary leaves out results and checkpoints', async () => {
    const release = deferred()
    const runs = engine([
      once('summary', async (ctx) => {
        await ctx.step('a', { onResume: 'repeat' }, () => 'result')
        await ctx.step('b', { onResume: 'repeat' }, async (step) => {
          await step.checkpoint('fact')
          await release.promise
        })
      }),
    ])
    const { id } = await runs.start('summary', {})
    const view = async () => (await runs.list()).find((run) => run.id === id)
    while ((await view())?.steps?.[1]?.status !== 'started') await Bun.sleep(1)
    const [a, b] = (await view())!.steps!
    expect(Object.keys(a!).sort()).toEqual(['attempt', 'finishedAt', 'key', 'startedAt', 'status'])
    expect(Object.keys(b!).sort()).toEqual(['attempt', 'key', 'startedAt', 'status'])
    release.resolve()
    await runs.settled()
  })

  test('an ended run has no steps on its view, and get still has them', async () => {
    const runs = engine([
      once('fails', async (ctx) =>
        ctx.step('a', { onResume: 'repeat' }, () => {
          throw new Error('no')
        }),
      ),
    ])
    const { id } = await runs.start('fails', {})
    await runs.wait(id)
    await runs.settled()
    const view = runs.snapshot().find((run) => run.id === id)
    expect(view?.status).toBe('failed')
    expect(view?.steps).toBeUndefined()
    expect((await runs.get(id))?.steps[0]?.error?.message).toBe('no')
  })

  test('steps are in the order they started; a retried step moves to its new attempt', async () => {
    let time = 100
    const release = deferred()
    const runs = engine(
      [
        once('ordered', async (ctx) => {
          await ctx.step('first', { onResume: 'repeat' }, () => 1)
          await ctx.step(
            'flaky',
            { onResume: 'repeat', retry: { attempts: 1, backoffMs: 1 } },
            async (step) => {
              if (step.attempt === 1) throw new Error('once')
              await release.promise
            },
          )
        }),
      ],
      { now: () => (time += 1) },
    )
    const { id } = await runs.start('ordered', {})
    const view = () => runs.snapshot().find((run) => run.id === id)
    while (view()?.steps?.[1]?.attempt !== 2) await Bun.sleep(1)
    const steps = view()!.steps!
    expect(steps.map((step) => step.key)).toEqual(['first', 'flaky'])
    expect(steps[0]!.startedAt).toBeLessThan(steps[1]!.startedAt)
    expect(steps[1]!.status).toBe('started')
    release.resolve()
    await runs.settled()
  })

  test('a live run held by another tab gets its steps from the store, and no progress', async () => {
    const release = deferred()
    const reported = deferred()
    const store = memoryStore()
    const table = createLockTable()
    const hub = busHub()
    const definition = once('elsewhere', async (ctx) => {
      await ctx.step('inflight', { onResume: 'repeat' }, async (step) => {
        step.report({ done: 1 })
        reported.resolve()
        await release.promise
      })
    })
    const owner = engine([definition], { store, locks: table.locksFor('owner'), bus: hub.bus() })
    const other = engine([definition], { store, locks: table.locksFor('other'), bus: hub.bus() })
    const { id } = await owner.start('elsewhere', {})
    await reported.promise
    const mine = () => owner.snapshot().find((run) => run.id === id)
    const theirs = () => other.snapshot().find((run) => run.id === id)
    while (theirs()?.steps?.[0]?.status !== 'started') await Bun.sleep(1)
    expect(theirs()?.heldBy).toBe('other-tab')
    expect(theirs()?.progress).toBeUndefined()
    expect(mine()?.progress).toEqual({ done: 1 })
    release.resolve()
    await owner.settled()
    other.close()
  })
})

describe('scope.report', () => {
  test('ten reports make ten notifications and no store writes', async () => {
    const release = deferred()
    const { store, calls } = counted(memoryStore())
    let heard = 0
    let during = { heard: 0, writes: 0, gets: 0, lists: 0 }
    let progress: unknown
    const runs = engine(
      [
        once('reports', async (ctx) => {
          await ctx.step('work', { onResume: 'repeat' }, async (step) => {
            while (!runs.snapshot().find((run) => run.id === ctx.runId)?.steps?.length) await Bun.sleep(1)
            const before = { heard, writes: calls.write, gets: calls.get, lists: calls.list }
            for (let i = 1; i <= 10; i += 1) step.report({ done: i, of: 10 })
            during = {
              heard: heard - before.heard,
              writes: calls.write - before.writes,
              gets: calls.get - before.gets,
              lists: calls.list - before.lists,
            }
            progress = runs.snapshot().find((run) => run.id === ctx.runId)?.progress
            await release.promise
          })
        }),
      ],
      { store },
    )
    runs.subscribe(() => {
      heard += 1
    })
    const { id } = await runs.start('reports', {})
    while (during.heard === 0) await Bun.sleep(1)
    expect(during).toEqual({ heard: 10, writes: 0, gets: 0, lists: 0 })
    expect(progress).toEqual({ done: 10, of: 10 })
    release.resolve()
    await runs.settled()
    expect(runs.snapshot().find((run) => run.id === id)?.progress).toBeUndefined()
  })

  test('a report made before a refresh lists the run reaches subscribers on its view', async () => {
    const seen: unknown[] = []
    const base = memoryStore()
    // Snapshot reads land after the quick step has reported and returned.
    const store: RunStore = {
      ...base,
      list: async (filter) => {
        const rows = await base.list(filter)
        if (!filter.live) await Bun.sleep(20)
        return rows
      },
    }
    const runs = engine(
      [
        once('early', async (ctx) => {
          await ctx.step('quick', { onResume: 'repeat' }, (step) => {
            step.report('first')
          })
        }),
      ],
      { store },
    )
    runs.subscribe(() => {
      for (const view of runs.snapshot()) if (view.progress !== undefined) seen.push(view.progress)
    })
    const { id } = await runs.start('early', {})
    await runs.wait(id)
    await runs.settled()
    expect(seen).toContain('first')
  })

  test('a refresh whose read missed a run executing here keeps it in the snapshot', async () => {
    const release = deferred()
    const reported = deferred()
    const listed = deferred()
    const hold = deferred()
    const base = memoryStore()
    let delayNext = false
    const store: RunStore = {
      ...base,
      list: async (filter) => {
        const rows = await base.list(filter)
        if (filter.live || !delayNext) return rows
        delayNext = false
        listed.resolve()
        await hold.promise
        return rows
      },
    }
    const runs = engine(
      [
        once('slow', async (ctx) => {
          await ctx.step('work', { onResume: 'repeat' }, async (step) => {
            step.report('going')
            reported.resolve()
            await release.promise
          })
        }),
      ],
      { store },
    )
    await runs.settled()
    // A snapshot read made before the run exists, which lands after its report.
    delayNext = true
    void runs.sweep()
    await listed.promise
    const { id } = await runs.start('slow', {})
    await reported.promise
    const view = () => runs.snapshot().find((run) => run.id === id)
    expect(view()?.progress).toBe('going')
    hold.resolve()
    await Bun.sleep(1)
    expect(view()?.progress).toBe('going')
    release.resolve()
    await runs.settled()
  })

  test('a report leaves the other runs’ views as they were', async () => {
    const release = deferred()
    const block = deferred()
    const runs = engine([
      once('blocked', async (ctx) => {
        await ctx.step('wait', { onResume: 'repeat' }, () => block.promise)
      }),
      once('reports', async (ctx) => {
        await ctx.step('work', { onResume: 'repeat' }, async (step) => {
          await release.promise
          step.report('half')
        })
      }),
    ])
    const blocked = await runs.start('blocked', {})
    const reporting = await runs.start('reports', {})
    const view = (id: string) => runs.snapshot().find((run) => run.id === id)
    while (view(blocked.id)?.steps?.length !== 1 || view(reporting.id)?.steps?.length !== 1) await Bun.sleep(1)
    const before = view(blocked.id)!
    let after: unknown
    const unsubscribe = runs.subscribe(() => {
      if (view(reporting.id)?.progress === 'half') after = view(blocked.id)
    })
    release.resolve()
    while (after === undefined) await Bun.sleep(1)
    unsubscribe()
    expect(after).toBe(before)
    block.resolve()
    await runs.settled()
  })

  test('progress clears when the step fails, and a report after the step ends is ignored', async () => {
    let kept: { report: (detail: unknown) => void } | undefined
    const runs = engine([
      once('fails', async (ctx) => {
        await ctx.step('a', { onResume: 'repeat' }, (step) => {
          kept = step
          step.report('almost')
          throw new Error('no')
        })
      }),
    ])
    const { id } = await runs.start('fails', {})
    await runs.wait(id)
    await runs.settled()
    let heard = 0
    runs.subscribe(() => {
      heard += 1
    })
    kept!.report('late')
    expect(heard).toBe(0)
    expect(runs.snapshot().find((run) => run.id === id)?.progress).toBeUndefined()
  })

  test('progress clears when a stopped step returns', async () => {
    const release = deferred()
    const runs = engine([
      once('stops', async (ctx) => {
        await ctx.step('a', { onResume: 'repeat' }, async (step) => {
          step.report('going')
          await release.promise
        })
        await ctx.step('b', { onResume: 'repeat' }, () => 1)
      }),
    ])
    const { id } = await runs.start('stops', {})
    const view = () => runs.snapshot().find((run) => run.id === id)
    while (view()?.progress !== 'going') await Bun.sleep(1)
    await runs.stop(id)
    release.resolve()
    await runs.settled()
    expect(view()?.status).toBe('stopped')
    expect(view()?.progress).toBeUndefined()
  })
})

describe('plan', () => {
  const three = (body?: (key: string) => unknown) =>
    defineRun({
      kind: 'planned',
      version: 1,
      plan: () => [{ key: 'a', label: 'First' }, { key: 'b' }, { key: 'c' }],
      async run(ctx) {
        for (const key of ['a', 'b', 'c']) await ctx.step(key, { onResume: 'repeat' }, () => body?.(key))
      },
    })

  test('a view of a run that has done one of three planned steps lists all three', async () => {
    const release = deferred()
    const runs = engine([three((key) => (key === 'b' ? release.promise : undefined))])
    const { id } = await runs.start('planned', {})
    while ((await runs.get(id))?.run.currentStep?.key !== 'b') await Bun.sleep(1)
    const expected = [{ key: 'a', label: 'First' }, { key: 'b' }, { key: 'c' }]
    expect((await runs.get(id))?.run.plan).toEqual(expected)
    while (runs.snapshot().find((run) => run.id === id)?.plan === undefined) await Bun.sleep(1)
    expect(runs.snapshot().find((run) => run.id === id)?.plan).toEqual(expected)
    release.resolve()
    await runs.settled()
  })

  test('a definition without a plan writes no plan field', async () => {
    const runs = engine([once('plain', async (ctx) => ctx.step('a', { onResume: 'repeat' }, () => 1))])
    const { id } = await runs.start('plain', {})
    await runs.wait(id)
    expect('plan' in (await runs.get(id))!.run).toBe(false)
  })

  test('a plan that throws, rejects or returns junk is reported and the run completes', async () => {
    const plans = [
      () => {
        throw new Error('no')
      },
      async () => {
        throw new Error('no')
      },
      () => [{ label: 'no key' }] as never,
      () => 'nope' as never,
    ]
    for (const plan of plans) {
      const events: RunEvent[] = []
      const runs = engine(
        [defineRun({ kind: 'bad', version: 1, plan, run: async (ctx) => ctx.step('a', { onResume: 'repeat' }, () => 1) })],
        { onEvent: (event) => events.push(event) },
      )
      const { id } = await runs.start('bad', {})
      await runs.wait(id)
      expect((await runs.get(id))?.run.status).toBe('completed')
      expect('plan' in (await runs.get(id))!.run).toBe(false)
      expect(events.some((event) => event.type === 'plan.failed' && event.runId === id)).toBe(true)
    }
  })

  test('the row keeps only key and label, copied', async () => {
    const entries = [{ key: 'a', label: 'A', extra: 1 }]
    const runs = engine([
      defineRun({ kind: 'copy', version: 1, plan: () => entries, run: async (ctx) => ctx.step('a', { onResume: 'repeat' }, () => 1) }),
    ])
    const { id } = await runs.start('copy', {})
    await runs.wait(id)
    entries[0]!.label = 'changed'
    expect((await runs.get(id))?.run.plan).toEqual([{ key: 'a', label: 'A' }])
  })

  const uploads = (options: {
    hang?: () => boolean
    label?: boolean
    listResume?: OnResume<string[]>
    listBody?: () => Promise<string[]> | string[]
  }) =>
    defineRun({
      kind: 'branches',
      version: 1,
      plan: (_input, results) => [
        { key: 'list' },
        ...((results.get('list') as string[] | undefined) ?? []).map((name) =>
          options.label ? { key: `upload:${name}`, label: `Upload ${name}` } : { key: `upload:${name}` },
        ),
      ],
      async run(ctx) {
        const names = await ctx.step('list', { onResume: options.listResume ?? 'repeat' }, options.listBody ?? (() => ['x', 'y']))
        for (const name of names) {
          await ctx.step(`upload:${name}`, { onResume: 'repeat' }, async () => {
            if (options.hang?.()) await new Promise(() => {})
            return name
          })
        }
      },
    })

  test('a plan that depends on a result changes in the step’s completed write', async () => {
    const planned = counted(memoryStore())
    const flat = counted(memoryStore())
    const runs = engine([uploads({})], { store: planned.store })
    const plain = engine(
      [
        once('flat', async (ctx) => {
          const names = await ctx.step('list', { onResume: 'repeat' }, () => ['x', 'y'])
          for (const name of names) await ctx.step(`upload:${name}`, { onResume: 'repeat' }, () => name)
        }),
      ],
      { store: flat.store },
    )
    const { id } = await runs.start('branches', {})
    await runs.wait(id)
    const other = await plain.start('flat', {})
    await plain.wait(other.id)
    expect((await runs.get(id))?.run.plan).toEqual([{ key: 'list' }, { key: 'upload:x' }, { key: 'upload:y' }])
    // The plan rode on writes the run makes anyway.
    expect(planned.calls.write).toBe(flat.calls.write)
  })

  test('a resumed run works out its plan from the results journaled before the crash', async () => {
    const store = memoryStore()
    const table = createLockTable()
    let hang = true
    const first = engine([uploads({ hang: () => hang })], { store, locks: table.locksFor('first') })
    const { id } = await first.start('branches', {})
    while ((await store.get(id))?.run.currentStep?.key !== 'upload:x') await Bun.sleep(1)
    first.close()
    table.kill('first')
    hang = false

    const written: RunChange[] = []
    const logged: RunStore = {
      ...store,
      write: (runId, claim, change) => {
        written.push(change)
        return store.write(runId, claim, change)
      },
    }
    // A newer bundle with labels: its plan can only come from the journaled `list` result.
    const second = engine([uploads({ label: true })], { store: logged, locks: table.locksFor('second') })
    await second.settled()
    const expected = [{ key: 'list' }, { key: 'upload:x', label: 'Upload x' }, { key: 'upload:y', label: 'Upload y' }]
    const running = written.find((change) => change.run?.status === 'running')
    expect(running?.run?.plan).toEqual(expected)
    expect((await store.get(id))?.run.status).toBe('completed')
    expect((await store.get(id))?.run.plan).toEqual(expected)
    second.close()
  })

  test('a step completed by reconcile on resume updates the plan', async () => {
    const store = memoryStore()
    const table = createLockTable()
    const listResume: OnResume<string[]> = { reconcile: async () => ({ happened: true, result: ['z'] }) }
    const first = engine([uploads({ listResume, listBody: () => new Promise(() => {}) })], {
      store,
      locks: table.locksFor('first'),
    })
    const { id } = await first.start('branches', {})
    while ((await store.get(id))?.run.currentStep?.key !== 'list') await Bun.sleep(1)
    first.close()
    table.kill('first')

    const second = engine([uploads({ listResume })], { store, locks: table.locksFor('second') })
    await second.settled()
    expect((await store.get(id))?.run.status).toBe('completed')
    expect((await store.get(id))?.run.plan).toEqual([{ key: 'list' }, { key: 'upload:z' }])
    second.close()
  })

  test('the crash matrix passes over a definition with a plan', async () => {
    await crashMatrix({
      ...threeStepRun,
      definition: (ledger) => ({
        ...threeStepRun.definition(ledger),
        plan: () => [{ key: 'read' }, { key: 'send' }, { key: 'record' }],
      }),
    })
  })

  test('a step the plan doesn’t list is reported once', async () => {
    const events: RunEvent[] = []
    const runs = engine(
      [
        defineRun({
          kind: 'surprise',
          version: 1,
          plan: () => [{ key: 'a' }],
          async run(ctx) {
            await ctx.step('a', { onResume: 'repeat' }, () => 1)
            await ctx.step('extra', { onResume: 'repeat', retry: { attempts: 1, backoffMs: 0 } }, (step) => {
              if (step.attempt === 1) throw new Error('again')
            })
          },
        }),
      ],
      { onEvent: (event) => events.push(event) },
    )
    const { id } = await runs.start('surprise', {})
    await runs.wait(id)
    expect(events.filter((event) => event.type === 'step.unplanned')).toEqual([
      { type: 'step.unplanned', runId: id, step: 'extra' },
    ])
  })

  test('a plan that never settles times out as plan.failed and the run completes', async () => {
    const events: RunEvent[] = []
    const runs = engine(
      [
        defineRun({
          kind: 'hangs',
          version: 1,
          run: async (ctx) => ctx.step('a', { onResume: 'repeat' }, () => 1),
          plan: () => new Promise<never>(() => {}),
        }),
      ],
      { onEvent: (event) => events.push(event), planTimeoutMs: 10 },
    )
    const { id } = await runs.start('hangs', {})
    await runs.wait(id)
    expect((await runs.get(id))?.run.status).toBe('completed')
    expect(events.filter((event) => event.type === 'plan.failed').length).toBe(2)
  })

  test('an input that fails to decode, with no plan, still starts the run before it fails', async () => {
    const events: RunEvent[] = []
    const base = memoryStore()
    const store: RunStore = {
      ...base,
      getBlob: async () => {
        throw new Error('gone')
      },
    }
    const runs = engine([once('blob', async () => 1)], { store, onEvent: (event) => events.push(event) })
    const { id } = await runs.start('blob', { file: new Blob(['x']) })
    await runs.wait(id)
    expect((await runs.get(id))?.run.status).toBe('failed')
    expect(events).toContainEqual({ type: 'run.started', runId: id })
  })
})
