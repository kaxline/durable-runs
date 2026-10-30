import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const SRC = join(import.meta.dir, '..', 'src')

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.tsx?$/.test(entry.name) ? [path] : []
  })
}

function imports(text: string): string[] {
  return [...text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((match) => match[1]!)
}

const files = sourceFiles(SRC).map((path) => ({
  path: relative(SRC, path),
  text: readFileSync(path, 'utf8'),
}))

/** Which outside modules each entry point may use. Everything else in `src` may use none. */
const ALLOWED: Record<string, string[]> = {
  'stores/dexie.ts': ['dexie'],
  'react.ts': ['react'],
}

describe('the package boundary', () => {
  test('it can move to its own repo: no import reaches outside the package', () => {
    const leaks = files.flatMap(({ path, text }) =>
      imports(text)
        .filter((source) => !source.startsWith('.') && !(ALLOWED[path] ?? []).includes(source))
        .map((source) => `${path} imports ${source}`),
    )
    expect(leaks).toEqual([])
  })

  test('core reaches a peer dependency through no chain of files', () => {
    const entry = 'engine.ts'
    const seen = new Set<string>()
    const walk = (path: string) => {
      if (seen.has(path)) return
      seen.add(path)
      const file = files.find((candidate) => candidate.path === path)
      if (!file) throw new Error(`No file ${path}`)
      for (const source of imports(file.text)) {
        if (!source.startsWith('.')) throw new Error(`${path} imports ${source}`)
        walk(join(path, '..', `${source}.ts`))
      }
    }
    walk(entry)
    expect(seen.has('stores/dexie.ts')).toBe(false)
    expect(seen.has('react.ts')).toBe(false)
  })

  test('it holds no author-facing copy: words live with the host, keyed by kind', () => {
    const copy = ['Keep this tab', 'Couldn’t', 'Publish', 'Try again', 'Running', "Didn't finish"]
    const found = files
      .filter(({ path }) => !path.startsWith('testing/'))
      .flatMap(({ path, text }) => {
        // Comments may name them; strings may not.
        const strings = [...text.matchAll(/'[^'\n]*'|`[^`\n]*`|"[^"\n]*"/g)].map((match) => match[0])
        return copy.filter((word) => strings.some((value) => value.includes(word))).map((word) => `${path}: ${word}`)
      })
    expect(found).toEqual([])
  })

  test('it touches no browser API at import time', () => {
    // A statement at column 0 runs on import. Declarations of functions and types don't.
    const toplevel = files.flatMap(({ path, text }) =>
      text
        .split('\n')
        .filter((line) => /^\S/.test(line) && !/^(import|export (type|function|async function|class|interface|\{)|function|async function|type|interface|class|\/|\*|\}|\))/.test(line))
        .filter((line) => /\b(navigator|document|window|indexedDB)\b/.test(line))
        .map((line) => `${path}: ${line}`),
    )
    expect(toplevel).toEqual([])
  })
})
