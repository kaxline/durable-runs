import type { Encoded } from './types'

const TAG = '$runs'

export class RunValueError extends Error {
  override name = 'RunValueError'
}

type EncodeOptions = {
  redact: ReadonlySet<string>
  putBlob: (blob: Blob) => Promise<string>
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * JSON values, `bigint`, `Date`, `Blob` and `File` are allowed, and the same refusal applies on
 * every store, so a definition that works on one works on the next. Redacted keys are dropped here.
 * Bytes go through `putBlob` before the row naming them is written.
 */
export async function encodeValue(value: unknown, options: EncodeOptions): Promise<Encoded | undefined> {
  if (value === undefined) return undefined
  return encodeInner(value, options, [], '$')
}

async function encodeInner(
  value: unknown,
  options: EncodeOptions,
  ancestors: object[],
  path: string,
): Promise<Encoded> {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value as Encoded
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RunValueError(`${path} is ${value}, which a run can't store`)
    return value
  }
  if (typeof value === 'bigint') return { [TAG]: 'bigint', value: value.toString() }
  if (typeof value !== 'object') throw new RunValueError(`${path} is a ${typeof value}, which a run can't store`)
  if (value instanceof Date) return { [TAG]: 'date', value: value.getTime() }
  if (value instanceof Blob) {
    const id = await options.putBlob(value)
    if (typeof File !== 'undefined' && value instanceof File) {
      return { [TAG]: 'file', id, name: value.name, type: value.type, lastModified: value.lastModified }
    }
    return { [TAG]: 'blob', id, type: value.type }
  }
  if (ancestors.includes(value)) throw new RunValueError(`${path} is circular`)
  const within = [...ancestors, value]
  if (Array.isArray(value)) {
    const out: Encoded[] = []
    for (let i = 0; i < value.length; i += 1) {
      if (value[i] === undefined) throw new RunValueError(`${path}[${i}] is undefined`)
      out.push(await encodeInner(value[i], options, within, `${path}[${i}]`))
    }
    return out
  }
  if (!isPlainObject(value)) {
    throw new RunValueError(`${path} is a ${value.constructor?.name ?? 'class instance'}; a run holds ids, not live objects`)
  }
  const out: { [key: string]: Encoded } = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined || options.redact.has(key)) continue
    out[key] = await encodeInner(entry, options, within, `${path}.${key}`)
  }
  return TAG in out ? { [TAG]: 'object', value: out } : out
}

export async function decodeValue(
  value: Encoded | undefined,
  getBlob: (id: string) => Promise<Blob | null>,
): Promise<unknown> {
  if (value === undefined || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return Promise.all(value.map((entry) => decodeValue(entry, getBlob)))
  const tag = value[TAG]
  if (tag === 'bigint') return BigInt(value.value as string)
  if (tag === 'date') return new Date(value.value as number)
  if (tag === 'object') return decodeEntries(value.value as { [key: string]: Encoded }, getBlob)
  if (tag === 'blob' || tag === 'file') {
    const blob = await getBlob(value.id as string)
    if (!blob) throw new RunValueError(`Stored bytes ${String(value.id)} are missing`)
    if (tag === 'file') {
      return new File([blob], value.name as string, {
        type: value.type as string,
        lastModified: value.lastModified as number,
      })
    }
    return blob.type === value.type ? blob : blob.slice(0, blob.size, value.type as string)
  }
  return decodeEntries(value, getBlob)
}

async function decodeEntries(
  value: { [key: string]: Encoded },
  getBlob: (id: string) => Promise<Blob | null>,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) out[key] = await decodeValue(entry, getBlob)
  return out
}
