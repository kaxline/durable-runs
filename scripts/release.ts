/**
 * Releases the package: sets the version in every tracked package.json, names the changelog's
 * Unreleased section after it, commits, pushes main, waits for CI, then tags, pushes the tag and
 * waits for the Release workflow to publish to npm.
 *
 *   bun run release                  patch increment, or finish an unreleased version (see below)
 *   bun run release minor|major      increment that part
 *   bun run release 0.3.0            set this exact version
 *   bun run release --dry-run        run the checks and print the plan; change nothing
 *   bun run release --yes            don't ask before pushing
 *
 * A version in package.json with no tag is an unfinished release: the bump was committed but the
 * tag was never pushed, or CI failed. With no argument the script finishes that version, so after
 * a CI failure, fix main and run it again.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/
const INCREMENTS = ['patch', 'minor', 'major'] as const
type Increment = (typeof INCREMENTS)[number]

export function isVersion(value: string): boolean {
  return SEMVER.test(value)
}

/** The version after `current` for an increment, or `arg` itself when it is a version. */
export function nextVersion(current: string, arg: string): string {
  if (isVersion(arg)) return arg
  if (!INCREMENTS.includes(arg as Increment)) {
    throw new Error(`"${arg}" is not patch, minor, major or a version like 1.2.3`)
  }
  const m = SEMVER.exec(current)
  if (!m || m[4]) throw new Error(`Can't increment "${current}"; give the version to release`)
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])]
  if (arg === 'major') return `${major + 1}.0.0`
  if (arg === 'minor') return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}

/** `text` with its top-level "version" set, keeping the file's formatting. */
export function setPackageVersion(text: string, version: string): string {
  const pkg = JSON.parse(text) as { version?: unknown }
  if (typeof pkg.version !== 'string') throw new Error('package.json has no version')
  // The first "version" key in a package.json is the top-level one unless it sits after a nested
  // object; the parse below catches that case.
  const out = text.replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`)
  if ((JSON.parse(out) as { version?: unknown }).version !== version) {
    throw new Error('Could not find the top-level "version" field to replace')
  }
  return out
}

/**
 * `text` with the section for `version` headed `## <version>`. It renames `## Unreleased`, or
 * `## <previous>` when `previous` is an unreleased version being renumbered.
 */
export function releaseChangelog(text: string, version: string, previous?: string): string {
  if (changelogSection(text, version) !== undefined) return text
  for (const from of ['Unreleased', previous]) {
    if (!from) continue
    const section = changelogSection(text, from)
    if (section === undefined) continue
    if (!section.trim()) throw new Error(`The changelog's "${from}" section is empty`)
    return text.replace(headingPattern(from), `## ${version}`)
  }
  throw new Error(`The changelog has no "## Unreleased" or "## ${version}" section`)
}

/** The body of the changelog section headed `## <name>`, or undefined when there is none. */
export function changelogSection(text: string, name: string): string | undefined {
  const m = headingPattern(name).exec(text)
  if (!m) return undefined
  const rest = text.slice(m.index + m[0].length)
  const next = rest.search(/^## /m)
  return (next === -1 ? rest : rest.slice(0, next)).trim()
}

function headingPattern(name: string): RegExp {
  return new RegExp(`^## ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*$`, 'm')
}

// ---------------------------------------------------------------------------------------------

const CHANGELOG = 'CHANGELOG.md'

function run(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function succeeds(cmd: string, args: string[]): boolean {
  return spawnSync(cmd, args, { stdio: 'ignore' }).status === 0
}

/** Runs a command with its output on the terminal; throws when it fails. */
function show(cmd: string, args: string[]): void {
  const r = spawnSync(cmd, args, { stdio: 'inherit' })
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited with ${r.status}`)
}

function step(message: string): void {
  console.log(`\n==> ${message}`)
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function tagExists(tag: string): { local: boolean; remote: boolean } {
  return {
    local: succeeds('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}`]),
    remote: run('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`]) !== '',
  }
}

function onNpm(name: string, version: string): boolean {
  // npm caches the package's metadata for the registry's max-age (300s), so without
  // --prefer-online a check after the preflight one can miss a version published since.
  return succeeds('npm', ['view', `${name}@${version}`, 'version', '--prefer-online'])
}

/** Waits for `workflow`'s run on `sha` to appear, then watches it; throws when it fails. */
async function watchWorkflow(workflow: string, sha: string): Promise<void> {
  let run_: { databaseId: number; url: string } | undefined
  for (let i = 0; i < 60 && !run_; i++) {
    const runs = JSON.parse(
      run('gh', ['run', 'list', '--workflow', workflow, '--commit', sha, '--limit', '1',
        '--json', 'databaseId,url']),
    ) as { databaseId: number; url: string }[]
    run_ = runs[0]
    if (!run_) await sleep(5000)
  }
  if (!run_) throw new Error(`No ${workflow} run started for ${sha.slice(0, 7)} within 5 minutes`)
  console.log(run_.url)
  const r = spawnSync('gh', ['run', 'watch', String(run_.databaseId), '--exit-status',
    '--interval', '15', '--compact'], { stdio: 'inherit' })
  if (r.status !== 0) throw new Error(`${workflow} failed: ${run_.url}`)
}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question(`${question} [y/N] `)
  rl.close()
  return /^y(es)?$/i.test(answer.trim())
}

async function main(argv: string[]): Promise<void> {
  const dryRun = argv.includes('--dry-run')
  const yes = argv.includes('--yes')
  const positional = argv.filter((a) => !a.startsWith('--'))
  const unknown = argv.filter((a) => a.startsWith('--') && a !== '--dry-run' && a !== '--yes')
  if (unknown.length || positional.length > 1) {
    throw new Error('Usage: bun run release [patch|minor|major|<version>] [--dry-run] [--yes]')
  }
  const arg = positional[0]

  // In a dry run a failed precondition is reported and the plan still printed.
  const problems: string[] = []
  const require_ = (ok: boolean, message: string) => {
    if (ok) return
    if (!dryRun) throw new Error(message)
    problems.push(message)
  }

  step('Checking the repository')
  const branch = run('git', ['branch', '--show-current'])
  require_(branch === 'main', `Release from main; this checkout is on ${branch || 'a detached HEAD'}`)
  require_(run('git', ['status', '--porcelain']) === '', 'The working tree has uncommitted changes')
  run('git', ['fetch', '--quiet', 'origin', 'main', '--tags'])
  const behind = Number(run('git', ['rev-list', '--count', 'HEAD..origin/main']))
  require_(behind === 0, `This checkout is ${behind} commits behind origin/main; pull first`)
  require_(succeeds('gh', ['auth', 'status']), 'gh is not signed in; run gh auth login')

  const files = run('git', ['ls-files', '--', 'package.json', '**/package.json'])
    .split('\n')
    .filter(Boolean)
  const root = JSON.parse(readFileSync('package.json', 'utf8')) as { name: string; version: string }
  const current = root.version
  const currentTag = tagExists(`v${current}`)
  const unreleased = !currentTag.local && !currentTag.remote

  let version: string
  if (arg === undefined) version = unreleased ? current : nextVersion(current, 'patch')
  else if (unreleased && !isVersion(arg)) {
    throw new Error(
      `${current} is in package.json but was never tagged. Run with no argument to release it, ` +
        'or give the exact version to release instead.',
    )
  } else version = nextVersion(current, arg)
  const tag = `v${version}`

  const exists = tagExists(tag)
  require_(!exists.remote, `${tag} is already on origin`)
  if (exists.local) {
    const tagged = run('git', ['rev-parse', `refs/tags/${tag}^{commit}`])
    require_(tagged === run('git', ['rev-parse', 'HEAD']),
      `Local tag ${tag} points at ${tagged.slice(0, 7)}, not HEAD; delete it or check out that commit`)
  }
  const publishable = files
    .map((f) => ({ file: f, pkg: JSON.parse(readFileSync(f, 'utf8')) as { name?: string; private?: boolean } }))
    .filter(({ pkg }) => pkg.name && !pkg.private)
  for (const { pkg } of publishable) {
    require_(!onNpm(pkg.name!, version), `${pkg.name}@${version} is already on npm`)
  }

  const changelog = readFileSync(CHANGELOG, 'utf8')
  const nextChangelog = releaseChangelog(changelog, version, unreleased ? current : undefined)
  const edits = new Map<string, string>()
  for (const f of files) {
    const text = readFileSync(f, 'utf8')
    const next = setPackageVersion(text, version)
    if (next !== text) edits.set(f, next)
  }
  if (nextChangelog !== changelog) edits.set(CHANGELOG, nextChangelog)

  console.log(`\nRelease ${tag} (package.json is at ${current}${unreleased ? ', untagged' : ''})`)
  console.log(edits.size
    ? `  1. Set the version in ${[...edits.keys()].join(', ')} and commit "Release ${version}"`
    : '  1. The version and changelog are already set; no commit')
  console.log('  2. Push main and wait for CI')
  console.log(`  3. ${exists.local ? 'Push' : 'Create and push'} tag ${tag}; wait for the Release workflow`)
  console.log(`  4. Check npm for ${publishable.map(({ pkg }) => `${pkg.name}@${version}`).join(', ')}`)
  console.log('  5. Create a GitHub release from the changelog section')

  if (dryRun) {
    console.log(problems.length
      ? `\nA real run would stop here:\n${problems.map((p) => `  - ${p}`).join('\n')}`
      : '\nDry run: nothing changed.')
    return
  }
  if (!yes && !(await confirm(`\nPush to origin and publish ${tag}?`))) {
    console.log('Stopped; nothing changed.')
    return
  }

  if (edits.size) {
    step(`Committing Release ${version}`)
    for (const [f, text] of edits) writeFileSync(f, text)
    show('git', ['add', ...edits.keys()])
    show('git', ['commit', '-q', '-m', `Release ${version}`])
  }
  const sha = run('git', ['rev-parse', 'HEAD'])

  step('Pushing main')
  show('git', ['push', 'origin', 'HEAD:main'])

  step('Waiting for CI')
  await watchWorkflow('ci.yml', sha)

  step(`Tagging ${tag}`)
  if (!exists.local) show('git', ['tag', '-a', tag, '-m', tag])
  show('git', ['push', 'origin', `refs/tags/${tag}`])

  step('Waiting for the Release workflow')
  await watchWorkflow('release.yml', sha)

  step('Checking npm')
  for (const { pkg } of publishable) {
    let found = false
    for (let i = 0; i < 24 && !found; i++) {
      found = onNpm(pkg.name!, version)
      if (!found) await sleep(5000)
    }
    if (!found) throw new Error(`${pkg.name}@${version} is not on npm 2 minutes after the workflow passed; check the workflow log`)
    console.log(`${pkg.name}@${version} is on npm`)
  }

  step('Creating the GitHub release')
  const notes = changelogSection(readFileSync(CHANGELOG, 'utf8'), version) ?? ''
  const r = spawnSync('gh', ['release', 'create', tag, '--verify-tag', '--title', tag, '--notes-file', '-'],
    { input: notes, stdio: ['pipe', 'inherit', 'inherit'] })
  if (r.status !== 0) throw new Error(`gh release create failed; ${tag} is published on npm`)

  console.log(`\nReleased ${tag}.`)
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    console.error(`\nrelease: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}
