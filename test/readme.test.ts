import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

/**
 * The README's `ts` and `tsx` samples, type-checked against `src`. Samples are joined into one
 * module in order, so a later one can use what an earlier one defined; their imports are merged.
 * A block fenced as `ts standalone` is checked as a module of its own. The package name in the
 * README is resolved to `src` through `paths`, and the app's own functions come from `PRELUDE`.
 */
const ROOT = join(import.meta.dir, '..')
const README = readFileSync(join(ROOT, 'README.md'), 'utf8')
const NAME = /^(__PKG__|@[^/'"]+\/[^/'"]+|[^@/'"][^/'"]*)$/

const PRELUDE = `
type Session = { token: string }
declare function fetchPage(url: string, signal: AbortSignal): Promise<{ ok: boolean; text: string }>
declare function summarize(text: string): Promise<string>
declare function saveItem(itemId: string, summary: string, idempotencyKey: string): Promise<void>
declare function findOrder(orderId: string): Promise<{ id: string } | null>
declare function reserveOrderId(cartId: string): Promise<string>
declare function placeOrder(orderId: string): Promise<void>
declare function loadDraft(postId: string): Promise<{ title: string; body: string }>
declare function publish(session: Session, draft: { title: string; body: string }, key: string): Promise<string>
declare function currentSession(): Session | null
declare function currentAccountId(): string | null
declare function myStore(name: string): import('${'__PKG__'}').RunStore
declare function listFiles(folder: string): Promise<string[]>
declare function uploadFile(name: string): Promise<void>
`

type Block = { lang: string; standalone: boolean; code: string }

function blocks(markdown: string): Block[] {
  return [...markdown.matchAll(/^```(ts|tsx)( standalone)?\n([\s\S]*?)^```$/gm)].map((match) => ({
    lang: match[1]!,
    standalone: Boolean(match[2]),
    code: match[3]!,
  }))
}

function packageName(markdown: string): string {
  const heading = markdown.match(/^# (\S+)$/m)
  if (!heading || !NAME.test(heading[1]!)) throw new Error('The README has no package name heading')
  return heading[1]!
}

/** Moves every import to the top, one statement per module, so joined samples don't redeclare. */
function joinSamples(samples: string[]): string {
  const named = new Map<string, Set<string>>()
  const bodies: string[] = []
  for (const sample of samples) {
    const body = sample.replace(/^import (type )?\{([^}]*)\} from '([^']+)'\n/gm, (_all, type, names, from) => {
      const set = named.get(from) ?? new Set<string>()
      for (const name of (names as string).split(',').map((entry) => entry.trim()).filter(Boolean)) {
        set.add(type ? `type ${name.replace(/^type /, '')}` : name)
      }
      named.set(from, set)
      return ''
    })
    bodies.push(body)
  }
  const imports = [...named].map(([from, names]) => `import { ${[...names].join(', ')} } from '${from}'`)
  return [...imports, ...bodies].join('\n')
}

function check(files: Record<string, string>, name: string): string[] {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    types: ['bun'],
    jsx: ts.JsxEmit.ReactJSX,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    baseUrl: ROOT,
    paths: {
      [name]: ['src/index.ts'],
      [`${name}/memory`]: ['src/stores/memory.ts'],
      [`${name}/dexie`]: ['src/stores/dexie.ts'],
      [`${name}/sqlite`]: ['src/stores/sqlite.ts'],
      [`${name}/react`]: ['src/react.ts'],
      [`${name}/testing`]: ['src/testing/index.ts'],
    },
  }
  const host = ts.createCompilerHost(options)
  const read = host.readFile.bind(host)
  const exists = host.fileExists.bind(host)
  const getSource = host.getSourceFile.bind(host)
  host.readFile = (path) => files[path] ?? read(path)
  host.fileExists = (path) => path in files || exists(path)
  host.getSourceFile = (path, version, ...rest) =>
    path in files ? ts.createSourceFile(path, files[path]!, version) : getSource(path, version, ...rest)
  const program = ts.createProgram(Object.keys(files), options, host)
  return ts
    .getPreEmitDiagnostics(program)
    .filter((diagnostic) => diagnostic.file && diagnostic.file.fileName in files)
    .map((diagnostic) => {
      const { line } = diagnostic.file!.getLineAndCharacterOfPosition(diagnostic.start ?? 0)
      const text = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')
      return `${diagnostic.file!.fileName.replace(ROOT, '')}:${line + 1} ${text}`
    })
}

describe('the README', () => {
  test('every ts and tsx sample type-checks against src', () => {
    const name = packageName(README)
    const all = blocks(README)
    const joined = all.filter((block) => !block.standalone).map((block) => block.code)
    expect(joined.length).toBeGreaterThan(5)
    const prelude = PRELUDE.replaceAll('__PKG__', name)
    const files: Record<string, string> = {
      [join(ROOT, 'test', '__readme_samples__.tsx')]: `${joinSamples(joined)}\n${prelude}\nexport {}\n`,
    }
    all
      .filter((block) => block.standalone)
      .forEach((block, index) => {
        files[join(ROOT, 'test', `__readme_standalone_${index}__.ts`)] =
          `import type { RunRow, StepRow } from '${name}'\nexport ${block.code}`
      })
    expect(check(files, name)).toEqual([])
  }, 60_000)

  test('the RunStore shown matches the one exported', () => {
    const shown = blocks(README).find((block) => block.standalone && block.code.startsWith('interface RunStore'))
    const source = readFileSync(join(ROOT, 'src', 'types.ts'), 'utf8')
    const members = (text: string) =>
      [...text.matchAll(/^\s+(readonly \w+|\w+\??)\(?/gm)].map((match) => match[1]!.replace('?', ''))
    const exported = source.slice(source.indexOf('export interface RunStore'))
    const body = exported.slice(0, exported.indexOf('\n}'))
    expect(shown).toBeDefined()
    expect(members(shown!.code).sort()).toEqual(members(body.replace(/^\s+\/\*\*.*$/gm, '')).sort())
  })
})
