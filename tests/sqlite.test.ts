import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { COLUMNS, generate, random, tiffin } from '../src/data/tiffin.ts'
import type { Row, Value } from '../src/engine/ast.ts'
import { bind } from '../src/engine/binder.ts'
import { execute } from '../src/engine/executor.ts'
import { RULES, optimize } from '../src/engine/optimizer.ts'
import type { RuleId } from '../src/engine/optimizer.ts'
import { parse } from '../src/engine/parser.ts'
import { randomQuery } from './random-query.ts'

/**
 * SQLite is the referee. Each random query runs there and here, and here it runs once for every
 * stage of optimization, so a rule that changes an answer is caught along with its name.
 *
 * FUZZ=50000 SEED=3 npm test    runs more queries, from a different starting point
 */
const COUNT = Number(process.env.FUZZ ?? 1500)
const SEED = Number(process.env.SEED ?? 1)

// Small tables with extra NULLs: edge cases turn up more often, and slow plans stay quick.
const next = random(SEED * 7919)
const data = generate(SEED, { customers: 24, restaurants: 14, riders: 8, orders: 60 })
const mayBeNull: Record<string, number[]> = { customers: [2, 3], restaurants: [3, 4], riders: [2], orders: [1, 2, 3, 6], order_items: [2, 4] }
for (const [table, columns] of Object.entries(mayBeNull)) {
  data[table] = data[table].map((row) => row.map((v, i) => (columns.includes(i) && next() < 0.08 ? null : v)))
}

const sqlite = new DatabaseSync(':memory:')
for (const [table, rows] of Object.entries(data)) {
  sqlite.exec(`CREATE TABLE ${table} (${COLUMNS[table].map((c) => `${c.name} ${c.type}`).join(', ')})`)
  const insert = sqlite.prepare(`INSERT INTO ${table} VALUES (${COLUMNS[table].map(() => '?').join(', ')})`)
  for (const row of rows) insert.run(...row)
}
const everyColumn = Object.entries(COLUMNS).flatMap(([table, columns]) => columns.map((c) => ({ table, column: c.name })))

const same = (a: Value, b: Value) => a === b || (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)))
const sameRow = (a: Row, b: Row) => a.length === b.length && a.every((v, i) => same(v, b[i]))
const text = (row: Row) => row.map((v) => (typeof v === 'number' ? v.toPrecision(10) : String(v))).join('|')
const sorted = (rows: Row[]) => [...rows].sort((a, b) => (text(a) < text(b) ? -1 : 1))
const sameRows = (a: Row[], b: Row[]) => a.length === b.length && a.every((row, i) => sameRow(row, b[i]))

test(`${COUNT} random queries give the same answer as SQLite at every stage of optimization`, () => {
  let plans = 0
  let answered = 0
  const fired = new Map<string, number>()
  for (let i = 0; i < COUNT; i++) {
    const q = randomQuery(next)
    const run = (sql: string) => {
      const statement = sqlite.prepare(sql)
      statement.setReturnArrays(true)
      return statement.all() as unknown as Row[]
    }
    const expected = run(q.sql)
    const everything = q.unlimited ? new Set(run(q.unlimited).map(text)) : null

    // Vary the indexes and switch rules off, so rules are tested alone as well as together.
    const catalog = tiffin(everyColumn.filter(() => next() < 0.4), data)
    const disabled = new Set<RuleId>(next() < 0.5 ? [] : RULES.map((r) => r.id).filter(() => next() < 0.3))
    let stages: { id: string; rows: Row[] }[]
    try {
      const { plan } = bind(parse(q.sql), catalog)
      stages = optimize(plan, catalog, disabled).map((step) => ({ id: step.id, rows: execute(step.plan, catalog).rows }))
    } catch (error) {
      throw new Error(`Query ${i} failed: ${q.sql}\n${(error as Error).stack}`)
    }
    if (expected.length) answered++
    for (const { id, rows } of stages) {
      fired.set(id, (fired.get(id) ?? 0) + 1)
      plans++
      const explain = `Query ${i}, after "${id}" (seed ${SEED}):\n${q.sql}\nswitched off: ${[...disabled].join(', ') || 'nothing'}`
      if (everything) {
        assert.equal(rows.length, expected.length, explain)
        for (const row of rows) assert.ok(everything.has(text(row)), `${explain}\nunexpected row ${text(row)}`)
      } else if (q.exact) {
        assert.ok(sameRows(rows, expected), `${explain}\ngot  ${rows.slice(0, 5).map(text).join(' / ')}\nwant ${expected.slice(0, 5).map(text).join(' / ')}`)
      } else {
        assert.ok(sameRows(sorted(rows), sorted(expected)), `${explain}\ngot  ${rows.length} rows: ${sorted(rows).slice(0, 5).map(text).join(' / ')}\nwant ${expected.length} rows: ${sorted(expected).slice(0, 5).map(text).join(' / ')}`)
        const keys = (all: Row[]) => all.map((row) => q.sortedBy.map((at) => row[at]))
        assert.ok(sameRows(keys(rows), keys(expected)), `${explain}\nrows are right, but in the wrong order`)
      }
    }
  }
  console.log(`  ${COUNT} queries, ${plans} plans checked, ${answered} queries returned rows. Rules that fired: ${[...fired].map(([id, n]) => `${id} ${n}`).join(', ')}`)
  for (const rule of RULES) assert.ok((fired.get(rule.id) ?? 0) > COUNT / 100, `${rule.id} hardly ever ran, so it isn't really being tested`)
})
