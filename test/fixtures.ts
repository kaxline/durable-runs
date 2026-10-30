import { defineRun } from '../src/engine'
import type { CrashMatrixOptions, EffectLedger } from '../src/testing'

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
