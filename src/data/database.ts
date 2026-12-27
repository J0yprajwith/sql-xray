import type { Row, StoredType, Value } from '../engine/ast.ts'
import { Catalog } from '../engine/catalog.ts'
import type { Column } from '../engine/catalog.ts'
import { SqlError, query, run } from '../engine/index.ts'
import { plainName } from '../engine/names.ts'
import { repeated } from '../engine/rules.ts'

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
  /** The columns that name one row of a table. */
  keys: { table: string; columns: string[] }[]
  /** Saved queries, as the SQL that makes them. */
  views: { name: string; sql: string }[]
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
  private primary: { table: string; columns: string[] }[] = []
  private saved: { name: string; sql: string }[] = []
  private counts = { table: 0, insert: 0, expression: 0, statement: 0 }
  /** Rows gone through by `apply`, which would take too long on a big file full of changes. */
  private applied = 0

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
  /** A primary key. It has an index too. */
  key(table: string, columns: string[]) {
    this.index(table, columns)
    if (columns.length) this.primary.push({ table, columns })
  }
  /** A file can make a placeholder for a view first. The last one counts. */
  view(name: string, sql: string) {
    this.saved = [...this.saved.filter((v) => v.name !== name), { name, sql }]
  }
  link(table: string, column: string, toTable: string, toColumn: string | null) {
    this.pairs.push({ table, column, toTable, toColumn })
  }
  /**
   * Carries out a statement that changes what has been read so far, such as UPDATE, INSERT … SELECT or CREATE TABLE … AS.
   * The engine does the work on a copy, and the result is put back.
   */
  apply(sql: string): boolean {
    this.applied += this.tables.reduce((sum, t) => sum + t.rows.length, 100)
    if (this.applied > 20_000_000) return false
    const catalog = new Catalog()
    const raws = new Map<string, RawTable>()
    for (const t of this.tables) {
      const name = plainName(t.name, 'table')
      if (raws.has(name)) continue
      raws.set(name, t)
      const settled = t.columns.map((c, i) => settle(c.type, t.rows, i))
      catalog.addTable(name, t.columns.map((c, i) => ({ name: plainName(c.name, `column${i + 1}`), type: settled[i].type })), t.rows.map((_, r) => settled.map((s) => s.values[r])))
    }
    const before = new Map([...catalog.tables].map(([name, t]) => [name, { table: t, stats: t.stats }]))
    try {
      run(sql, catalog, 10_000_000)
    } catch (error) {
      if (error instanceof SqlError) return false
      throw error
    }
    for (const [name, table] of catalog.tables) {
      if (before.get(name)?.table === table && before.get(name)!.stats === table.stats) continue // untouched
      const raw = raws.get(name) ?? this.table(name, [])
      const rows = table.rows.flatMap((r) => (r ? [[...r]] : []))
      raw.total += rows.length - raw.rows.length
      raw.rows = rows
      raw.columns = table.columns.map((c) => raw.columns.find((old, at) => plainName(old.name, `column${at + 1}`) === c.name) ?? { name: c.name, type: c.type === 'TEXT' ? 'text' : c.type === 'REAL' ? 'real' : 'int' })
    }
    this.kept = this.tables.reduce((sum, t) => sum + t.rows.length, 0)
    return true
  }
  skipped(what: keyof Collector['counts']) {
    this.counts[what]++
  }

  finish(title: string): Database {
    const { counts } = this
    if (!this.tables.length) throw new OpenError(this.saved.length ? 'This file has views but no tables.' : "There are no tables in this file. If it's a SQL export, make sure it includes the data and not only a list of queries.")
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

    const keys = this.primary.flatMap((k) => {
      const table = names.get(k.table.toLowerCase())
      const columns = k.columns.map((c) => find(k.table, c))
      return table && columns.every((c) => c !== undefined) ? [{ table, columns: columns as string[] }] : []
    })

    if (cut.length) notes.push(`Only part of ${cut.length === 1 ? 'one big table was' : `${cut.length} big tables were`} loaded: ${cut.join(', ')}. Answers only count the rows that are here.`)
    if (renamed.length) notes.push(`Some names changed so you can write them without quotes: ${renamed.slice(0, 4).join(', ')}${renamed.length > 4 ? ` and ${renamed.length - 4} more` : ''}.`)
    if (counts.table) notes.push(`${count(counts.table, 'table was', 'tables were')} left out because the way ${counts.table === 1 ? 'it is' : 'they are'} defined isn't supported.`)
    if (counts.insert) notes.push(`${count(counts.insert, 'INSERT was', 'INSERTs were')} left out because ${counts.insert === 1 ? "it isn't" : "they aren't"} written in a way this page can read.`)
    if (counts.expression) notes.push(`${count(counts.expression, 'value is', 'values are')} NULL here because the file has a calculation there that isn't supported here.`)
    if (counts.statement) notes.push(`${count(counts.statement, 'statement that changes the data was', 'statements that change the data were')} left out because ${counts.statement === 1 ? 'it uses' : 'they use'} something that isn't supported here. Some rows may differ from the original.`)
    if (tables.every((t) => !t.rows.length)) notes.push('This file has no rows, only the tables. If you exported it, include the data as well.')
    if (several) notes.push(`${count(several, 'index covers', 'indexes cover')} more than one column. Here each works on its first column only.`)
    return { title, tables, indexes: [...indexes.values()], links, keys, views: this.saved, labels, notes: [...this.notes, ...notes] }
  }
}

/** Binary values arrive as \x and two digits for every byte, or as the raw bytes themselves. */
function readable(v: string, type: Declared): Value {
  const digits = /^\\x((?:[0-9a-f]{2})*)$/i.exec(v)?.[1]
  if (type === 'bit') return digits ? parseInt(digits, 16) : /^\d+$/.test(v) ? Number(v) : [...v].reduce((n, c) => n * 256 + c.charCodeAt(0), 0)
  if (digits !== undefined) return binary(digits.length / 2)
  return type === 'bytes' && /[\0-\x08\x0e-\x1f\ufffd]/.test(v) ? binary(v.length) : v
}

/** Works out a value a file wrote as a calculation, such as 2 + 3 or NOW(). */
export function workOut(sql: string): Value | undefined {
  try {
    return query(`SELECT ${sql}`, NOTHING).rows[0][0]
  } catch {
    return undefined
  }
}
const NOTHING = new Catalog()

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

export function toCatalog(db: Pick<Database, 'tables' | 'indexes'> & Partial<Pick<Database, 'keys' | 'views'>>): Catalog {
  const catalog = new Catalog()
  for (const { name, columns, rows } of db.tables) {
    // A key only counts if the rows that were kept still follow it.
    const columnsOf = db.keys?.find((k) => k.table === name)?.columns ?? []
    const key = { columns: columnsOf, primary: true }
    const at = columnsOf.map((c) => columns.findIndex((d) => d.name === c))
    const holds = columnsOf.length > 0 && !rows.some((r) => at.some((i) => r[i] === null)) && !repeated(key, { columns }, rows)
    const counted = (c: Column) => (holds && columnsOf.length === 1 && c.name === columnsOf[0] && c.type === 'INTEGER' ? { ...c, auto: true } : c)
    catalog.addTable(name, columns.map(counted), rows, { keys: holds ? [key] : [] })
  }
  for (const { table, column } of db.indexes) catalog.createIndex(table, column)
  // A view can use another one that comes later in the file, so go round until nothing new works.
  let waiting = db.views ?? []
  for (let before = -1; before !== waiting.length; ) {
    before = waiting.length
    waiting = waiting.filter(({ sql }) => {
      try {
        run(sql, catalog)
        return false
      } catch (error) {
        if (error instanceof SqlError) return true
        throw error
      }
    })
  }
  return catalog
}

/** What to tell the reader about views that use something this engine doesn't have. */
export function lostViews(db: Database, catalog: Catalog): string[] {
  const lost = db.views.filter((v) => !catalog.view(v.name)).map((v) => v.name)
  return lost.length ? [`${count(lost.length, 'view was', 'views were')} left out because ${lost.length === 1 ? 'it uses' : 'they use'} something that isn't supported here: ${lost.slice(0, 5).join(', ')}${lost.length > 5 ? ' and others' : ''}.`] : []
}
