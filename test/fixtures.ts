import { defineRun } from '../src/engine'
import type { CrashMatrixOptions, EffectLedger } from '../src/testing'
import type { RunRow, StepRow } from '../src/types'

const UNTIL_MS = 2000

/** Polls `read` until `predicate` passes. Gives up before the runner's own timeout, naming the wait. */
export async function until<T>(
  read: () => T | Promise<T>,
  predicate: (value: T) => unknown,
  label: string,
): Promise<T> {
  const deadline = Date.now() + UNTIL_MS
  for (;;) {
    const value = await read()
    if (predicate(value)) return value
    if (Date.now() > deadline) {
      throw new Error(`Waited ${UNTIL_MS}ms for ${label}; last read ${Bun.inspect(value)}`)
    }
    await Bun.sleep(1)
  }
}

type Journal = { get(runId: string): Promise<{ run: RunRow; steps: StepRow[] } | null> }

/** Waits until the run is in a step: the one named `key`, or any. */
export function inStep(from: Journal, runId: string, key?: string) {
  return until(
    () => from.get(runId),
    (found) => found?.run.currentStep && (key === undefined || found.run.currentStep.key === key),
    key === undefined ? 'a step to start' : `step ${key} to start`,
  )
}

export type ThreeStepInput = { name: string; token?: string }

/** One step of each safe `onResume`, the shape the feed map has: read, send, record. */
export const threeStepRun: CrashMatrixOptions<ThreeStepInput> = {
  definition: (ledger: EffectLedger) =>
    defineRun({
      kind: 'three-step',
      version: 1,
      async run(ctx, input: ThreeStepInput) {
        const read = await ctx.step('read', { onResume: 'repeat' }, (step) => {
          ledger.hit('read', step.key)
          return `read ${input.name}`
        })
        const wallet = await ctx.need<string>('wallet')
        const hash = await ctx.step(
          'send',
          {
            onResume: {
              reconcile: async (checkpoints) =>
                ledger.happened('send')
                  ? { happened: true, result: (checkpoints[0] as string | undefined) ?? 'hash' }
                  : { happened: false },
            },
          },
          async (step) => {
            ledger.hit('send', step.key)
            await step.checkpoint('hash')
            return 'hash'
          },
        )
        await ctx.step('record', { onResume: 'repeat' }, (step) => {
          ledger.hit('record', step.key)
        })
        return { read, wallet, hash }
      },
    }),
  input: { name: 'clip', token: 'secret' },
  resources: { wallet: () => 'wallet' },
  exactlyOnce: ['send'],
  redactKeys: ['token'],
}
