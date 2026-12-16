import { describe, expect, test } from 'bun:test'
import {
  changelogSection,
  nextVersion,
  releaseChangelog,
  setPackageVersion,
} from '../scripts/release'

describe('nextVersion', () => {
  test('increments each part', () => {
    expect(nextVersion('0.0.2', 'patch')).toBe('0.0.3')
    expect(nextVersion('0.0.2', 'minor')).toBe('0.1.0')
    expect(nextVersion('1.4.2', 'major')).toBe('2.0.0')
  })
  test('takes an exact version as given', () => {
    expect(nextVersion('0.0.2', '0.3.0')).toBe('0.3.0')
    expect(nextVersion('0.0.2', '1.0.0-rc.1')).toBe('1.0.0-rc.1')
  })
  test('refuses other arguments and incrementing a prerelease', () => {
    expect(() => nextVersion('0.0.2', 'v0.0.3')).toThrow('not patch')
    expect(() => nextVersion('1.0.0-rc.1', 'patch')).toThrow("Can't increment")
  })
})

describe('setPackageVersion', () => {
  test('replaces the top-level version and keeps formatting', () => {
    const text = '{\n  "name": "x",\n  "version": "0.0.1",\n  "deps": { "a": "^1.0.0" }\n}\n'
    expect(setPackageVersion(text, '0.0.2')).toBe(text.replace('0.0.1', '0.0.2'))
  })
  test('refuses a file whose first "version" is nested', () => {
    const text = '{ "engines": { "version": "1" }, "version": "0.0.1" }'
    expect(() => setPackageVersion(text, '0.0.2')).toThrow('top-level')
  })
  test('refuses a file with no version', () => {
    expect(() => setPackageVersion('{ "name": "x" }', '0.0.2')).toThrow('no version')
  })
})

const LOG = '# Changelog\n\nIntro.\n\n## Unreleased\n\n- New thing\n\n## 0.0.1\n\nFirst.\n'

describe('releaseChangelog', () => {
  test('renames Unreleased', () => {
    const out = releaseChangelog(LOG, '0.0.2')
    expect(out).toContain('## 0.0.2\n\n- New thing')
    expect(out).not.toContain('Unreleased')
  })
  test('leaves a changelog that already has the version', () => {
    const done = LOG.replace('## Unreleased', '## 0.0.2')
    expect(releaseChangelog(done, '0.0.2')).toBe(done)
  })
  test('renumbers an unreleased version', () => {
    const done = LOG.replace('## Unreleased', '## 0.0.2')
    expect(releaseChangelog(done, '0.1.0', '0.0.2')).toContain('## 0.1.0\n\n- New thing')
  })
  test('refuses an empty Unreleased section and a missing one', () => {
    expect(() => releaseChangelog(LOG.replace('- New thing\n', ''), '0.0.2')).toThrow('empty')
    expect(() => releaseChangelog('# Changelog\n', '0.0.2')).toThrow('no "## Unreleased"')
  })
})

describe('changelogSection', () => {
  test('returns the section body up to the next heading', () => {
    expect(changelogSection(LOG, 'Unreleased')).toBe('- New thing')
    expect(changelogSection(LOG, '0.0.1')).toBe('First.')
    expect(changelogSection(LOG, '0.0.9')).toBeUndefined()
  })
  test("doesn't match a version that only starts the same", () => {
    expect(changelogSection('## 0.0.10\n\nTen.\n', '0.0.1')).toBeUndefined()
  })
})
