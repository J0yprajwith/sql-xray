import type { ColType, Row, Value } from './ast.ts'
import { BPlusTree } from './btree.ts'

export interface Column {
  name: string
  type: Exclude<ColType, 'NULL' | 'BOOLEAN'>
}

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
  rows: Row[]
  stats: Map<string, ColumnStats>
}

export class Catalog {
  tables = new Map<string, Table>()
  indexes: Index[] = []

  addTable(name: string, columns: Column[], rows: Row[]) {
    const stats = new Map(columns.map((c, i) => [c.name, analyzeColumn(rows, i)]))
    this.tables.set(name, { name, columns, rows, stats })
  }

  createIndex(table: string, column: string) {
    const t = this.tables.get(table)
    const at = t?.columns.findIndex((c) => c.name === column) ?? -1
    if (!t || at < 0) throw new Error(`No column ${table}.${column}`)
    const existing = this.findIndex(table, column)
    if (existing) return existing
    const tree = new BPlusTree()
    t.rows.forEach((row, i) => {
      const key = row[at]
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
    copy.indexes = this.indexes.filter((i) => wanted.some((w) => w.table === i.table && w.column === i.column))
    for (const w of wanted) copy.createIndex(w.table, w.column)
    return copy
  }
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
