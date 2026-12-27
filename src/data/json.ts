import type { Value } from '../engine/ast.ts'
import { OpenError } from './database.ts'
import type { Collector } from './database.ts'

const isRow = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const cell = (v: unknown): Value => (v === null || v === undefined ? null : typeof v === 'number' || typeof v === 'string' ? v : typeof v === 'boolean' ? Number(v) : JSON.stringify(v))

/** Reads a list of objects as a table, or an object that holds several lists as several tables. Also one object on each line. */
export function readJson(text: string, collector: Collector, one: string): Collector {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch (error) {
    try {
      data = text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as unknown)
    } catch {
      throw new OpenError(`This isn't valid JSON: ${(error as Error).message}`)
    }
  }
  const add = (name: string, list: unknown[]) => {
    const rows = list.filter(isRow)
    if (!rows.length) return
    const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))]
    const table = collector.table(name, columns.map((c) => ({ name: c, type: 'any' })))
    const at = columns.map((_, i) => i)
    for (const r of rows) collector.row(table, at, columns.map((c) => cell(r[c])))
    if (columns.includes('id')) collector.index(name, ['id'])
  }
  if (Array.isArray(data)) add(one, data)
  else if (isRow(data)) {
    for (const [name, value] of Object.entries(data)) if (Array.isArray(value)) add(name, value)
    if (!collector.tables.length) add(one, [data])
  }
  if (!collector.tables.length) throw new OpenError('This JSON file has no list of objects in it, so there are no rows to show.')
  return collector
}
