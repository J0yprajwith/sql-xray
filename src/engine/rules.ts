import { SqlError } from './ast.ts'
import type { Key, Row, Value } from './ast.ts'
import { bindChecks } from './binder.ts'
import type { Catalog, Change, Table } from './catalog.ts'
import { compile } from './expr.ts'

/**
 * Holds a change to the rules of its table before it's made: NOT NULL, PRIMARY KEY, UNIQUE and CHECK.
 * Columns that number themselves are filled in on the way. Returns the change that's ready to commit.
 */
export function hold(change: Change, catalog: Catalog): Change {
  const table = catalog.tables.get(change.table)!
  if (change.type !== 'insert') change = { ...change, rows: once(change) }
  if (change.type === 'delete' || !change.rows.length) return change
  if (change.type === 'insert') change = { ...change, rows: numbered(change.rows, table) }
  const targets = change.type === 'update' ? change.columns.map((name) => table.columns.findIndex((c) => c.name === name)) : []
  const fresh = change.type === 'insert' ? change.rows : change.rows.map(([id, ...values]) => {
    const next = [...table.rows[id as number]!]
    targets.forEach((at, i) => (next[at] = values[i]))
    return next as Row
  })
  const touched = (columns: string[]) => change.type === 'insert' || columns.some((c) => change.columns.includes(c))

  table.columns.forEach((c, at) => {
    const primary = table.rules.keys.some((k) => k.primary && k.columns.includes(c.name))
    if ((c.notNull || primary) && touched([c.name]) && fresh.some((row) => row[at] === null)) {
      throw new SqlError(`${table.name}.${c.name} can't be NULL${primary ? ", because it's the primary key" : ''}. Nothing was changed.`)
    }
  })
  const slots = new Map(table.columns.map((c, i) => [`${table.name}.${c.name}`, i]))
  bindChecks(table.rules.checks, table).forEach((check, i) => {
    const holds = compile(check, slots)
    if (fresh.some((row) => holds(row) === 0)) throw new SqlError(`A row breaks the rule CHECK (${table.rules.checks[i].text}). Nothing was changed.`)
  })
  const replaced = new Set(change.type === 'update' ? change.rows.map((r) => r[0] as number) : [])
  for (const key of table.rules.keys) {
    if (!touched(key.columns)) continue
    const twice = repeated(key, table, [...table.rows.filter((row, id) => row && !replaced.has(id)) as Row[], ...fresh])
    if (twice) throw new SqlError(`${table.name} can't have two rows with ${twice}, because ${key.primary ? "it's the primary key" : 'it has to be unique'}. Nothing was changed.`)
  }
  return change
}

/** With UPDATE … FROM, a row can be matched more than once. That's fine as long as it gets the same values each time. */
function once({ rows, table }: Change): Row[] {
  const seen = new Map<Value, Row>()
  return rows.filter((row) => {
    const before = seen.get(row[0])
    seen.set(row[0], row)
    if (before?.some((v, i) => v !== row[i])) throw new SqlError(`A row of ${table} is matched by several rows with different values, so it isn't clear which one to use. Make the condition find only one. Nothing was changed.`)
    return !before
  })
}

/** The first value of a key that comes up twice, written out, or null. A NULL never equals another. */
export function repeated(key: Key, table: Pick<Table, 'columns'>, rows: readonly (Row | null)[]): string | null {
  const at = key.columns.map((name) => table.columns.findIndex((c) => c.name === name))
  const seen = new Set<Value>()
  for (const row of rows) {
    if (!row) continue
    const values = at.map((i) => row[i])
    if (values.includes(null)) continue
    const id = values.length === 1 ? values[0] : JSON.stringify(values)
    if (seen.has(id)) return key.columns.map((c, i) => `${c} = ${typeof values[i] === 'string' ? `'${values[i]}'` : values[i]}`).join(' and ')
    seen.add(id)
  }
  return null
}

/** Gives new rows the next number in every column that counts by itself. */
function numbered(rows: Row[], table: Table): Row[] {
  const auto = table.columns.flatMap((c, i) => (c.auto ? [i] : []))
  if (!auto.length) return rows
  const next = auto.map((at) => table.rows.reduce((most, row) => Math.max(most, (row?.[at] as number) ?? 0), 0))
  return rows.map((row) => {
    const out = [...row]
    auto.forEach((at, i) => {
      if (out[at] === null) out[at] = ++next[i]
      else next[i] = Math.max(next[i], out[at] as number)
    })
    return out
  })
}
