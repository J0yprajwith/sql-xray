import type { Check, Key, NewColumn, Row, Value, View } from './ast.ts'
import { BPlusTree } from './btree.ts'
import { plainName } from './names.ts'

export type Column = NewColumn

/** What the optimizer knows about a column without looking at the rows again. */
export interface ColumnStats {
  distinct: number
  nullFraction: number
  /** The most frequent values and the fraction of rows each one takes up. */
  common: Map<Value, number>
  /** Equal-depth histogram: the same number of rows falls between each pair of neighbouring bounds. */
  bounds: Exclude<Value, null>[]
}

export interface Index {
  name: string
  table: string
  column: string
  tree: BPlusTree
}

export interface Table {
  name: string
  columns: Column[]
  /** A deleted row leaves a hole, so the numbers of the others never change and indexes can rely on them. */
  rows: (Row | null)[]
  /** Rows that are really there. */
  count: number
  stats: Map<string, ColumnStats>
  /** What every change is held to. */
  rules: Rules
}

export interface Rules {
  keys: Key[]
  checks: Check[]
}

/** Rows a statement wants to add, replace or remove. Nothing changes until it's committed. */
export interface Change {
  type: 'insert' | 'update' | 'delete'
  table: string
  /** The columns an update sets. */
  columns: string[]
  /** For inserts, whole rows. For updates, a row number and the new values. For deletes, a row number. */
  rows: Row[]
}

export class Catalog {
  tables = new Map<string, Table>()
  indexes: Index[] = []
  views = new Map<string, View>()

  /** Finds a table by its name, or by the way that name was written before it was loaded: `Order Details`. */
  find(name: string) {
    return this.tables.get(name) ?? this.tables.get(plainName(name))
  }

  view(name: string) {
    return this.views.get(name) ?? this.views.get(plainName(name))
  }

  addTable(name: string, columns: Column[], rows: Row[], rules: Partial<Rules> = {}) {
    const table: Table = { name, columns, rows: [...rows], count: rows.length, stats: new Map(), rules: { keys: [], checks: [], ...rules } }
    analyzeTable(table)
    this.tables.set(name, table)
  }

  dropTable(name: string) {
    this.tables.delete(name)
    this.indexes = this.indexes.filter((i) => i.table !== name)
  }

  /** Swap a table for one with other columns. `from` says where each new column's values come from: an old column, or one fixed value. */
  reshape(table: Table, name: string, columns: Column[], from: (string | { value: Value })[], rules: Rules) {
    const at = from.map((f) => (typeof f === 'string' ? table.columns.findIndex((c) => c.name === f) : f))
    const next: Table = { ...table, name, columns, rules, rows: table.rows.map((row) => row && at.map((a) => (typeof a === 'number' ? row[a] : a.value))) }
    analyzeTable(next)
    // Put it back in the same place in the list.
    this.tables = new Map([...this.tables].map(([key, t]) => (t === table ? [name, next] : [key, t])))
    this.indexes = this.indexes.flatMap((i) => {
      const now = i.table === table.name ? from.indexOf(i.column) : -1
      if (i.table !== table.name) return [i]
      return now < 0 ? [] : [{ ...i, table: name, column: columns[now].name, name: `idx_${name}_${columns[now].name}` }]
    })
    return next
  }

  dropIndex(name: string) {
    const before = this.indexes.length
    this.indexes = this.indexes.filter((i) => i.name !== name)
    return this.indexes.length < before
  }

  /** Carry out a change: the rows, every index on the table, and the statistics. */
  commit(change: Change) {
    const table = this.tables.get(change.table)!
    const indexes = this.indexes.filter((i) => i.table === table.name).map((i) => ({ tree: i.tree, at: table.columns.findIndex((c) => c.name === i.column) }))
    const replace = (id: number, next: Row | null) => {
      const old = table.rows[id] ?? null
      table.rows[id] = next
      for (const { tree, at } of indexes) {
        const [before, after] = [old?.[at] ?? null, next?.[at] ?? null]
        if (before === after) continue
        if (before !== null) tree.delete(before, id)
        if (after !== null) tree.insert(after, id)
      }
      table.count += (next ? 1 : 0) - (old ? 1 : 0)
    }
    if (change.type === 'insert') for (const row of change.rows) replace(table.rows.length, row)
    else if (change.type === 'delete') for (const [id] of change.rows) replace(id as number, null)
    else {
      const targets = change.columns.map((name) => table.columns.findIndex((c) => c.name === name))
      for (const [id, ...values] of change.rows) {
        const next = [...table.rows[id as number]!]
        targets.forEach((at, i) => (next[at] = values[i]))
        replace(id as number, next)
      }
    }
    analyzeTable(table)
  }

  createIndex(table: string, column: string) {
    const t = this.tables.get(table)
    const at = t?.columns.findIndex((c) => c.name === column) ?? -1
    if (!t || at < 0) throw new Error(`No column ${table}.${column}`)
    const existing = this.findIndex(table, column)
    if (existing) return existing
    const tree = new BPlusTree()
    t.rows.forEach((row, i) => {
      const key = row?.[at] ?? null
      if (key !== null) tree.insert(key, i)
    })
    const index = { name: `idx_${table}_${column}`, table, column, tree }
    this.indexes.push(index)
    return index
  }

  findIndex(table: string, column: string) {
    return this.indexes.find((i) => i.table === table && i.column === column)
  }

  /** Same tables, different indexes. Rows, statistics and existing trees are shared, not copied. */
  withIndexes(wanted: { table: string; column: string }[]) {
    const copy = new Catalog()
    copy.tables = this.tables
    copy.views = this.views
    copy.indexes = this.indexes.filter((i) => wanted.some((w) => w.table === i.table && w.column === i.column))
    for (const w of wanted) copy.createIndex(w.table, w.column)
    return copy
  }
}

function analyzeTable(table: Table) {
  const rows = table.rows.filter((r) => r !== null)
  table.stats = new Map(table.columns.map((c, i) => [c.name, analyzeColumn(rows, i)]))
}

const COMMON_VALUES = 12
const BUCKETS = 32

export function analyzeColumn(rows: Row[], at: number): ColumnStats {
  const counts = new Map<Value, number>()
  const values: Exclude<Value, null>[] = []
  for (const row of rows) {
    const v = row[at]
    if (v === null) continue
    values.push(v)
    counts.set(v, (counts.get(v) ?? 0) + 1)
  }
  const total = rows.length || 1
  values.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  // Only values that show up more often than average are worth remembering one by one.
  const average = values.length / (counts.size || 1)
  const common = new Map(
    [...counts]
      .filter(([, n]) => counts.size <= COMMON_VALUES || n > average * 1.25)
      .sort((a, b) => b[1] - a[1])
      .slice(0, COMMON_VALUES)
      .map(([v, n]) => [v, n / total]),
  )

  const bounds: Exclude<Value, null>[] = []
  if (values.length) {
    const buckets = Math.min(BUCKETS, values.length)
    for (let b = 0; b <= buckets; b++) bounds.push(values[Math.round((b / buckets) * (values.length - 1))])
  }
  return { distinct: counts.size, nullFraction: (rows.length - values.length) / total, common, bounds }
}
