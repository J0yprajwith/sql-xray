import type { Row, StoredType, Value } from '../engine/ast.ts'
import { Catalog } from '../engine/catalog.ts'
import type { Column } from '../engine/catalog.ts'
import { plainName } from '../engine/names.ts'

/** A file that can't be opened, with a reason the reader can act on. */
export class OpenError extends Error {}

/** What a file says a column holds. The values have the last word. */
export type Declared = 'int' | 'whole' | 'real' | 'bool' | 'text' | 'bytes' | 'bit' | 'any'

export interface RawTable {
  name: string
  /** A derived column is worked out from others, and many files leave its values out. */
  columns: { name: string; type: Declared; derived?: boolean }[]
  rows: Value[][]
  /** How many rows the file has, which can be more than were kept. */
  total: number
}

export interface Link {
  table: string
  column: string
  toTable: string
  toColumn: string
}

export interface Database {
  title: string
  tables: { name: string; columns: Column[]; rows: Row[] }[]
  indexes: { table: string; column: string }[]
  links: Link[]
  /** Names as the file writes them, such as FirstName for firstname. SQL doesn't mind either way. */
  labels: Record<string, string>
  /** What was left out or changed on the way in. */
  notes: string[]
}

/** The most rows kept from one table, and from a whole file. More would make every step slow without teaching anything new. */
export const MAX_ROWS = 50_000
export const MAX_TOTAL = 400_000

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
/** Pictures and other binary values are replaced by their size. */
export const binary = (bytes: number) => `(${count(Math.ceil(bytes), 'byte')})`

/** Gathers tables while a file is being read, then turns them into something the engine can use. */
export class Collector {
  tables: RawTable[] = []
  notes: string[] = []
  private cap: number
  private kept = 0
  private wanted: { table: string; columns: string[] }[] = []
  private pairs: { table: string; column: string; toTable: string; toColumn: string | null }[] = []
  private counts = { view: 0, table: 0, insert: 0, expression: 0 }

  constructor(cap = MAX_ROWS) {
    this.cap = cap
  }

  table(name: string, columns: RawTable['columns']): RawTable {
    const table: RawTable = { name, columns, rows: [], total: 0 }
    this.tables.push(table)
    return table
  }
  /** Adds a row, with `at` saying which column each value belongs to. */
  row(table: RawTable, at: number[], values: Value[]) {
    if (values.length !== at.length) return this.skipped('insert')
    if (this.full(table)) return
    table.total++
    const row: Value[] = table.columns.map(() => null)
    at.forEach((to, i) => to >= 0 && (row[to] = values[i]))
    table.rows.push(row)
    if (++this.kept > MAX_TOTAL) {
      this.cap = Math.floor(this.cap * 0.7)
      for (const t of this.tables) if (t.rows.length > this.cap) t.rows.length = this.cap
      this.kept = this.tables.reduce((sum, t) => sum + t.rows.length, 0)
    }
  }
  /** Counts a row without keeping it, for tables that have reached the limit. */
  full(table: RawTable): boolean {
    if (table.rows.length < this.cap) return false
    table.total++
    return true
  }
  index(table: string, columns: string[]) {
    if (columns.length) this.wanted.push({ table, columns })
  }
  link(table: string, column: string, toTable: string, toColumn: string | null) {
    this.pairs.push({ table, column, toTable, toColumn })
  }
  skipped(what: keyof Collector['counts']) {
    this.counts[what]++
  }

  finish(title: string): Database {
    const { counts } = this
    if (!this.tables.length) throw new OpenError(counts.view ? 'This file has views but no tables.' : "There are no tables in this file. If it's a SQL export, make sure it includes the data and not only a list of queries.")
    const notes: string[] = []
    const names = new Map<string, string>()
    const columnNames = new Map<string, Map<string, string>>()
    const unique = (raw: string, taken: Set<string>, fallback: string) => {
      const wanted = plainName(raw, fallback)
      let name = wanted
      for (let n = 2; taken.has(name); n++) name = `${wanted}_${n}`
      taken.add(name)
      return name
    }
    for (const t of this.tables) {
      const lost = t.columns.map((c, i) => !!c.derived && t.rows.every((r) => r[i] === null))
      if (!lost.includes(true) || !lost.includes(false)) continue
      notes.push(`${t.columns.filter((_, i) => lost[i]).map((c) => `${plainName(t.name)}.${plainName(c.name)}`).join(', ')} was left out. It's worked out from other columns, and the file doesn't hold its values.`)
      t.columns = t.columns.filter((_, i) => !lost[i])
      t.rows = t.rows.map((r) => r.filter((_, i) => !lost[i]))
    }
    const taken = new Set<string>()
    const renamed: string[] = []
    const labels: Record<string, string> = {}
    const label = (raw: string, plain: string) => {
      if (raw !== plain && raw.toLowerCase() === plain) labels[plain] ??= raw
    }
    const cut: string[] = []
    const tables = this.tables.map((raw) => {
      const name = unique(raw.name, taken, 'table')
      if (!names.has(raw.name.toLowerCase())) names.set(raw.name.toLowerCase(), name)
      label(raw.name, name)
      if (name !== raw.name.toLowerCase()) renamed.push(`${raw.name} is ${name}`)
      const used = new Set<string>()
      const mapped = new Map<string, string>()
      const settled = raw.columns.map((c, i) => settle(c.type, raw.rows, i))
      const columns = raw.columns.map((c, i): Column => {
        const plain = unique(c.name, used, `column${i + 1}`)
        mapped.set(c.name.toLowerCase(), plain)
        label(c.name, plain)
        return { name: plain, type: settled[i].type }
      })
      columnNames.set(raw.name.toLowerCase(), mapped)
      if (raw.total > raw.rows.length) cut.push(`${name} (${raw.rows.length.toLocaleString('en-US')} of ${raw.total.toLocaleString('en-US')} rows)`)
      return { name, columns, rows: raw.rows.map((_, r) => settled.map((s) => s.values[r])) }
    })

    const find = (table: string, column: string) => columnNames.get(table.toLowerCase())?.get(column.toLowerCase())
    const indexes = new Map<string, { table: string; column: string }>()
    let several = 0
    for (const { table, columns } of this.wanted) {
      const [name, column] = [names.get(table.toLowerCase()), find(table, columns[0])]
      if (!name || !column) continue
      if (columns.length > 1) several++
      indexes.set(`${name}.${column}`, { table: name, column })
    }
    const links: Link[] = []
    for (const p of this.pairs) {
      const [table, toTable] = [names.get(p.table.toLowerCase()), names.get(p.toTable.toLowerCase())]
      const column = find(p.table, p.column)
      const key = this.wanted.find((w) => w.table.toLowerCase() === p.toTable.toLowerCase() && w.columns.length === 1)?.columns[0]
      const toColumn = find(p.toTable, p.toColumn ?? key ?? '')
      if (table && column && toTable && toColumn) links.push({ table, column, toTable, toColumn })
    }

    if (cut.length) notes.push(`Only part of ${cut.length === 1 ? 'one big table was' : `${cut.length} big tables were`} loaded: ${cut.join(', ')}. Answers only count the rows that are here.`)
    if (renamed.length) notes.push(`Some names changed so you can write them without quotes: ${renamed.slice(0, 4).join(', ')}${renamed.length > 4 ? ` and ${renamed.length - 4} more` : ''}.`)
    if (counts.view) notes.push(`${count(counts.view, 'view was', 'views were')} left out. Only tables are loaded.`)
    if (counts.table) notes.push(`${count(counts.table, 'table was', 'tables were')} left out because the way ${counts.table === 1 ? 'it is' : 'they are'} defined isn't supported.`)
    if (counts.insert) notes.push(`${count(counts.insert, 'INSERT was', 'INSERTs were')} left out because the rows aren't written out in the file.`)
    if (counts.expression) notes.push(`${count(counts.expression, 'value is', 'values are')} NULL here because the file has a calculation there, not a value.`)
    if (several) notes.push(`${count(several, 'index covers', 'indexes cover')} more than one column. Here each works on its first column only.`)
    return { title, tables, indexes: [...indexes.values()], links, labels, notes: [...this.notes, ...notes] }
  }
}

/** Binary values arrive as \x and two digits for every byte, or as the raw bytes themselves. */
function readable(v: string, type: Declared): Value {
  const digits = /^\\x((?:[0-9a-f]{2})*)$/i.exec(v)?.[1]
  if (type === 'bit') return digits ? parseInt(digits, 16) : /^\d+$/.test(v) ? Number(v) : [...v].reduce((n, c) => n * 256 + c.charCodeAt(0), 0)
  if (digits !== undefined) return binary(digits.length / 2)
  return type === 'bytes' && /[\0-\x08\x0e-\x1f\ufffd]/.test(v) ? binary(v.length) : v
}

const NUMERIC = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/

/** Works out a column's type from what the file says and from the values that are really there. */
function settle(type: Declared, rows: Value[][], at: number): { type: StoredType; values: Value[] } {
  const raw = rows.map((r) => (typeof r[at] === 'string' && type !== 'text' ? readable(r[at], type) : r[at]))
  const asText = () => ({ type: 'TEXT' as const, values: raw.map((v) => (v === null ? null : String(v))) })
  if (type === 'text' || raw.every((v) => v === null)) return ['text', 'bytes', 'any'].includes(type) ? asText() : { type: type === 'real' ? 'REAL' : 'INTEGER', values: raw }
  let whole = true
  const values: Value[] = []
  for (const v of raw) {
    let n: Value = v
    if (typeof v === 'string') {
      if (type === 'bool' && /^(t|true|f|false)$/i.test(v)) n = /^t/i.test(v) ? 1 : 0
      else if (type === 'any' || type === 'bytes' || !NUMERIC.test(v)) return asText()
      else n = Number(v)
    }
    if (typeof n === 'number') {
      // A whole number too big to be exact is an id of some kind. Keep every digit.
      if (Number.isInteger(n) ? !Number.isSafeInteger(n) : !Number.isFinite(n)) return asText()
      if (!Number.isInteger(n)) whole = false
    }
    values.push(n)
  }
  return { type: whole && type !== 'real' ? 'INTEGER' : 'REAL', values }
}

export function toCatalog(db: Pick<Database, 'tables' | 'indexes'>): Catalog {
  const catalog = new Catalog()
  for (const { name, columns, rows } of db.tables) catalog.addTable(name, columns, rows)
  for (const { table, column } of db.indexes) catalog.createIndex(table, column)
  return catalog
}
