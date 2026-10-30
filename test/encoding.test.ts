import { describe, expect, test } from 'bun:test'
import { decodeValue, encodeValue, RunValueError } from '../src/encoding'

function roundTrip(value: unknown, redact: string[] = []) {
  const blobs = new Map<string, Blob>()
  return encodeValue(value, {
    redact: new Set(redact),
    putBlob: async (blob) => {
      const id = `blob-${blobs.size}`
      blobs.set(id, blob)
      return id
    },
  }).then((encoded) => {
    // Stores may keep it as text.
    const stored = encoded === undefined ? undefined : JSON.parse(JSON.stringify(encoded))
    return decodeValue(stored, async (id) => blobs.get(id) ?? null)
  })
}

describe('value encoding', () => {
  test('keeps what JSON would lose', async () => {
    const when = new Date(1000)
    const out = (await roundTrip({ big: 12345678901234567890n, when, list: [1, 'a', null], skip: undefined })) as any
    expect(out.big).toBe(12345678901234567890n)
    expect(out.when).toEqual(when)
    expect(out.list).toEqual([1, 'a', null])
    expect('skip' in out).toBe(false)
  })

  test('keeps a File with its name, type and time', async () => {
    const file = new File(['bytes'], 'a.txt', { type: 'image/png', lastModified: 5 })
    const out = (await roundTrip({ file })) as { file: File }
    expect(out.file).toBeInstanceOf(File)
    expect(out.file.name).toBe('a.txt')
    expect(out.file.type).toBe('image/png')
    expect(out.file.lastModified).toBe(5)
    expect(await out.file.text()).toBe('bytes')
  })

  test('an object using the tag key comes back unchanged', async () => {
    expect(await roundTrip({ $runs: 'bigint', value: '1' })).toEqual({ $runs: 'bigint', value: '1' })
  })

  test('strips redacted keys at any depth', async () => {
    expect(await roundTrip({ keep: 1, token: 'x', deep: [{ token: 'y', keep: 2 }] }, ['token'])).toEqual({
      keep: 1,
      deep: [{ keep: 2 }],
    })
  })

  test.each([
    ['a function', { fn: () => 1 }],
    ['a class instance', { map: new Map() }],
    ['NaN', { n: Number.NaN }],
    ['a hole', [undefined]],
  ])('refuses %s', async (_name, value) => {
    await expect(roundTrip(value)).rejects.toBeInstanceOf(RunValueError)
  })

  test('refuses a circular value', async () => {
    const value: { self?: unknown } = {}
    value.self = value
    await expect(roundTrip(value)).rejects.toBeInstanceOf(RunValueError)
  })

  test('a repeated object that isn’t circular is fine', async () => {
    const shared = { a: 1 }
    expect(await roundTrip({ one: shared, two: shared })).toEqual({ one: shared, two: shared })
  })
})
