import { createRuns, defineRun, type RunEvent, type RunView } from '../../src/index'
import { dexieStore } from '../../src/stores/dexie'

/** The effect ledger: what "the world" saw. A reconcile reads it to decide whether `record` landed. */
const LEDGER = 'runs-checks:ledger'
/** Every step attempt and the tab that made it, for reading a takeover after the fact. */
const LOG = 'runs-checks:log'

type LedgerEntry = { runId: string; key: string; tab: string; at: string }
type CheckInput = { file: File; sha256: string }
type CheckOutput = { name: string; size: number; sha256: string; sameBytes: boolean; ledgerEntries: number }

const tab = Math.random().toString(36).slice(2, 7)
const read = <T>(name: string): T[] => JSON.parse(localStorage.getItem(name) ?? '[]') as T[]
const append = (name: string, entry: unknown) => localStorage.setItem(name, JSON.stringify([...read(name), entry]))
const time = () => new Date().toISOString().slice(11, 23)
const ledgerFor = (runId: string) => read<LedgerEntry>(LEDGER).filter((entry) => entry.runId === runId)

function log(runId: string, step: string, attempt: number, note = '') {
  const where = `tab ${tab} (${document.visibilityState})`
  append(LOG, `${time()} ${where} run ${runId.slice(0, 8)} ${step} attempt ${attempt} ${note}`.trim())
}

async function sha256(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(new DOMException('Stopped', 'AbortError'))
    })
  })
}

const check = defineRun({
  kind: 'check',
  version: 1,
  async run(ctx, input: CheckInput): Promise<CheckOutput> {
    await ctx.step('wait', { onResume: 'repeat' }, async ({ attempt, signal }) => {
      log(ctx.runId, 'wait', attempt, 'started')
      await sleep(10_000, signal)
      log(ctx.runId, 'wait', attempt, 'finished')
    })

    await ctx.step(
      'record',
      {
        onResume: {
          reconcile: async () => {
            const found = ledgerFor(ctx.runId).length > 0
            log(ctx.runId, 'record', 0, `reconcile: ${found ? 'happened' : 'not found'}`)
            return found ? { happened: true, result: undefined } : { happened: false }
          },
        },
      },
      async ({ key, attempt, signal }) => {
        log(ctx.runId, 'record', attempt, 'effect')
        append(LEDGER, { runId: ctx.runId, key, tab, at: time() } satisfies LedgerEntry)
        await sleep(5_000, signal)
        log(ctx.runId, 'record', attempt, 'finished')
      },
    )

    return ctx.step('verify', { onResume: 'repeat' }, async ({ attempt }) => {
      log(ctx.runId, 'verify', attempt)
      const sha = await sha256(input.file)
      return {
        name: input.file.name,
        size: input.file.size,
        sha256: sha,
        sameBytes: sha === input.sha256,
        ledgerEntries: ledgerFor(ctx.runId).length,
      }
    })
  },
})

const events: string[] = []
const runs = createRuns({
  store: dexieStore({ name: 'runs-checks' }),
  definitions: [check],
  namespace: 'checks',
  onEvent: (event: RunEvent) => {
    events.unshift(`${time()} ${event.type}${event.runId ? ` ${event.runId.slice(0, 8)}` : ''}${event.status ? ` ${event.status}` : ''}`)
    render()
  },
})

async function start(file: File) {
  const run = await runs.start('check', { file, sha256: await sha256(file) } satisfies CheckInput)
  log(run.id, 'start', 0, `${file.name} ${file.size} bytes`)
}

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

byId<HTMLButtonElement>('start').onclick = () => {
  const file = byId<HTMLInputElement>('file').files?.[0]
  if (file) void start(file)
}
byId<HTMLButtonElement>('start-generated').onclick = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(64 * 1024))
  void start(new File([bytes], `generated-${tab}.bin`, { type: 'application/octet-stream', lastModified: Date.now() }))
}
byId<HTMLButtonElement>('clear').onclick = () => {
  localStorage.removeItem(LEDGER)
  localStorage.removeItem(LOG)
  void render()
}

function cell(text: string) {
  const td = document.createElement('td')
  td.textContent = text
  return td
}

function button(label: string, action: () => Promise<void>) {
  const element = document.createElement('button')
  element.textContent = label
  element.onclick = () => void action().then(render)
  return element
}

async function row(run: RunView): Promise<HTMLTableRowElement> {
  const tr = document.createElement('tr')
  const outcome = run.error
    ? `${run.error.name}: ${run.error.message}${run.failedStep ? ` (at ${run.failedStep})` : ''}`
    : run.status === 'completed'
      ? JSON.stringify(await runs.output(run.id))
      : ''
  tr.append(
    cell(run.id.slice(0, 8)),
    cell(run.status),
    cell(run.currentStep?.key ?? ''),
    cell(run.currentStep ? String(run.currentStep.attempt) : ''),
    cell(run.heldBy),
    cell(run.waitingFor ?? ''),
    cell(String(ledgerFor(run.id).length)),
    cell(outcome),
  )
  const actions = document.createElement('td')
  actions.append(button('Stop', () => runs.stop(run.id)), button('Try again', () => runs.retry(run.id)))
  tr.append(actions)
  return tr
}

let rendering = false
async function render() {
  if (rendering) return
  rendering = true
  try {
    const list = await runs.list()
    byId('runs').replaceChildren(...(await Promise.all(list.map(row))))
    byId('log').textContent = read<string>(LOG).slice(-40).reverse().join('\n')
    byId('events').textContent = events.slice(0, 40).join('\n')
    byId('facts').innerHTML = ''
    for (const fact of [
      `tab ${tab}`,
      `navigator.locks: ${'locks' in navigator ? 'yes' : 'no'}`,
      `visibility: ${document.visibilityState}`,
      `ledger entries: ${read(LEDGER).length}`,
    ]) {
      const span = document.createElement('span')
      span.textContent = fact
      byId('facts').append(span)
    }
  } finally {
    rendering = false
  }
}

runs.subscribe(() => void render())
setInterval(() => void render(), 500)
addEventListener('pageshow', (event) => {
  events.unshift(`${time()} pageshow persisted=${(event as PageTransitionEvent).persisted}`)
})
addEventListener('pagehide', (event) => {
  append(LOG, `${time()} tab ${tab} pagehide persisted=${(event as PageTransitionEvent).persisted}`)
})
document.addEventListener('freeze', () => append(LOG, `${time()} tab ${tab} freeze`))
document.addEventListener('resume', () => append(LOG, `${time()} tab ${tab} resume`))
await runs.ready
void render()
