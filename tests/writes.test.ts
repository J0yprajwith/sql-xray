import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { COLUMNS, generate, random, tiffin } from '../src/data/tiffin.ts'
import type { Row } from '../src/engine/ast.ts'
import { bindWrite } from '../src/engine/binder.ts'
import type { Catalog, Change } from '../src/engine/catalog.ts'
import { execute } from '../src/engine/executor.ts'
import { SqlError, analyze, query, run } from '../src/engine/index.ts'
import { optimize } from '../src/engine/optimizer.ts'
import { hold } from '../src/engine/rules.ts'
import { parseStatement } from '../src/engine/parser.ts'

const text = (row: Row) => row.map((v) => (typeof v === 'number' ? (v + 0).toPrecision(9) : String(v))).join('|')
const contents = (db: Catalog, table: string) => db.tables.get(table)!.rows.filter((r) => r !== null).map(text).sort()

/** Every index has to hold exactly the rows that are there, in order, and still be a proper tree. */
function checkIndexes(db: Catalog) {
  for (const { tree, table, column } of db.indexes) {
    const { rows, columns, count } = db.tables.get(table)!
    assert.equal(count, rows.filter((r) => r !== null).length)
    const at = columns.findIndex((c) => c.name === column)
    const want = rows.flatMap((r, id) => (r && r[at] !== null ? [`${r[at]} ${id}`] : [])).sort()
    const got: string[] = []
    let last: any = null
    tree.scan({}, (id, key) => {
      assert.ok(last === null || last <= key, 'index is out of order')
      last = key
      return got.push(`${key} ${id}`) > 0
    })
    assert.deepEqual(got.sort(), want, `${table}.${column}`)
    assert.equal(tree.size, want.length)
  }
}

const COUNT = Number(process.env.FUZZ ?? 1200)

test(`${COUNT} random changes leave the same rows as SQLite, and every index in step`, () => {
  const next = random(Number(process.env.SEED ?? 1) * 104729)
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1))
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]
  const chance = (p: number) => next() < p
  const everyColumn = Object.entries(COLUMNS).flatMap(([table, columns]) => columns.map((c) => ({ table, column: c.name })))

  let db!: Catalog
  let sqlite!: DatabaseSync
  let keyed = false
  const reset = () => {
    keyed = chance(0.5)
    const data = generate(int(1, 1000), { customers: 40, restaurants: 14, riders: 8, orders: 120 })
    db = tiffin(everyColumn.filter(() => chance(0.5)), data)
    sqlite = new DatabaseSync(':memory:')
    for (const [table, rows] of Object.entries(data)) {
      sqlite.exec(`CREATE TABLE ${table} (${COLUMNS[table].map((c) => `${c.name} ${c.type}${keyed && c.name === 'id' ? ' PRIMARY KEY' : ''}`).join(', ')})`)
      if (!keyed) db.tables.get(table)!.rules = { keys: [], checks: [] }
      const insert = sqlite.prepare(`INSERT INTO ${table} VALUES (${COLUMNS[table].map(() => '?').join(', ')})`)
      for (const row of rows) insert.run(...row)
    }
  }

  const where = (): string => pick([
    () => ` WHERE id ${pick(['=', '<', '>='])} ${int(1, 60)}`,
    () => ` WHERE id IN (${int(1, 20)}, ${int(1, 60)}, ${int(1, 120)})`,
    () => ` WHERE amount BETWEEN ${int(0, 300)} AND ${int(300, 900)} AND rider_id IS NOT NULL`,
    () => ` WHERE status = '${pick(['delivered', 'cancelled', 'lost'])}' OR id = ${int(1, 100)}`,
    () => ` WHERE customer_id IN (SELECT id FROM customers WHERE city = '${pick(['Pune', 'Mumbai', 'Hyderabad'])}')`,
    () => ` WHERE NOT EXISTS (SELECT 1 FROM riders d WHERE d.id = orders.rider_id)`,
    () => ` WHERE amount > (SELECT AVG(o.amount) FROM orders o WHERE o.customer_id = orders.customer_id)`,
    () => '',
  ])()
  const statement = (): string => {
    const r = next()
    if (r < 0.2) return `INSERT INTO orders VALUES (${int(1, 200)}, ${int(1, 40)}, ${pick(['3', 'NULL'])}, ${int(1, 8)}, '2026-0${int(1, 9)}-15', '${pick(['delivered', 'lost'])}', ${int(10, 2000)}), (${int(1, 200)}, NULL, 1, NULL, NULL, 'lost', 5)`
    if (r < 0.32) return `INSERT INTO orders (id, status, amount) SELECT id + ${int(100, 900)}, '${pick(['copied', 'lost'])}', amount * 2 FROM orders${where()}`
    if (r < 0.75) {
      const set = pick(['amount = amount + 10', "status = 'lost'", 'rider_id = NULL', 'customer_id = id, amount = customer_id', "placed_on = DATE(placed_on, '+1 month')", 'id = id + 1',
        'amount = (SELECT COUNT(*) FROM orders o WHERE o.status = orders.status)', 'amount = (SELECT MAX(amount) FROM orders)', "status = CASE WHEN amount > 500 THEN 'big' ELSE status END"])
      return `UPDATE orders SET ${set}${where()}`
    }
    if (r < 0.8) return `UPDATE customers SET city = '${pick(['Pune', 'Mumbai'])}' WHERE id < ${int(1, 40)}`
    return `DELETE FROM orders${where() || ' WHERE id > 100'}`
  }

  let changed = 0
  let turned = 0
  for (let i = 0; i < COUNT; i++) {
    if (i % 25 === 0) reset()
    const sql = statement()
    const explain = `Statement ${i}: ${sql}`
    // Every stage of optimization has to want the same change.
    const wants = (change: Change) => change.rows.map(text).sort()
    let change: Change | null = null
    for (const step of optimize(bindWrite(parseStatement(sql) as any, db), db)) {
      const run = execute(step.plan, db, Infinity).change!
      if (change) assert.deepEqual(wants(run), wants(change), `${explain}\nafter ${step.id}`)
      change = run
    }
    // Both have to turn down the same changes, because of a primary key, and leave everything as it was.
    let held: Change | null = null
    let refused = false
    try {
      held = hold(change!, db)
    } catch (error) {
      if (!(error instanceof SqlError)) throw error
    }
    try {
      sqlite.exec(sql)
    } catch {
      refused = true
    }
    if (refused && held && sql.includes('id = id + 1')) { // SQLite checks after every row, so it can trip over a row that was about to move
      reset()
      continue
    }
    assert.equal(!held, refused, explain)
    if (!held) turned++
    else db.commit(held)
    changed += held?.rows.length ?? 0
    for (const table of ['orders', 'customers']) {
      const statement = sqlite.prepare(`SELECT * FROM ${table}`)
      statement.setReturnArrays(true)
      assert.deepEqual(contents(db, table), (statement.all() as unknown as Row[]).map(text).sort(), explain)
    }
    checkIndexes(db)
  }
  console.log(`  ${COUNT} statements, ${changed} rows changed, ${turned} turned down by a key`)
})

test('looking at a change does not make it', () => {
  const db = tiffin()
  const a = analyze("DELETE FROM orders WHERE placed_on < '2026-02-01'", db)
  assert.ok(a.change!.rows.length > 100)
  assert.equal(db.tables.get('orders')!.count, 2400)
  db.commit(a.change!)
  assert.equal(db.tables.get('orders')!.count, 2400 - a.change!.rows.length)
  checkIndexes(db)
})

test('every index on a table makes changing it cost more', () => {
  const sql = 'UPDATE orders SET amount = amount + 1 WHERE id <= 100'
  const cost = (columns: string[]) => analyze(sql, tiffin(columns.map((column) => ({ table: 'orders', column }))), { advise: false }).steps.at(-1)!.work
  assert.equal(cost(['id', 'status']), cost(['id']), "an index on a column that isn't touched costs nothing")
  assert.ok(cost(['id', 'amount']) > cost(['id']) + 300)
})

test('tables can be made, filled, indexed and dropped', () => {
  const db = tiffin()
  assert.equal(run('CREATE TABLE notes (id INTEGER, body TEXT, score REAL)', db), "Created notes. It's empty.")
  assert.equal(run("INSERT INTO notes (body, id) VALUES ('b', 2), ('a', 1)", db), 'Added 2 rows to notes.')
  assert.equal(run('INSERT INTO notes SELECT id + 2, body, id FROM notes', db), 'Added 2 rows to notes.')
  assert.deepEqual(query('SELECT * FROM notes ORDER BY id', db).rows, [[1, 'a', null], [2, 'b', null], [3, 'a', 1], [4, 'b', 2]])
  assert.equal(run('CREATE INDEX whatever ON notes (id)', db), 'Created idx_notes_id.')
  assert.equal(run('DELETE FROM notes WHERE id = 3', db), 'Deleted 1 row from notes.')
  assert.equal(run('CREATE TABLE copy AS SELECT body, COUNT(*) AS n FROM notes GROUP BY body', db), 'Created copy with 2 rows.')
  checkIndexes(db)
  assert.equal(run('DROP INDEX idx_notes_id', db), 'Dropped idx_notes_id.')
  assert.equal(run('DROP TABLE notes', db), 'Dropped notes.')
  assert.throws(() => query('SELECT * FROM notes', db), /no table called notes/)
  for (const [sql, message] of [
    ['CREATE TABLE orders (id INTEGER)', /already a table called orders/],
    ['CREATE TABLE t (id INTEGER, id TEXT)', /two columns called id/],
    ["INSERT INTO riders VALUES (3, 'a', 'b', 'c')", /two rows with id = 3, because it's the primary key/],
    ["INSERT INTO riders VALUES (1, 'a')", /riders has 4 columns, but each new row has 2 values/],
    ["UPDATE orders SET amount = 'lots'", /amount holds INTEGER, but 'lots' is a TEXT/],
    ['UPDATE orders SET amont = 1', /Did you mean amount\?/],
    ['DELETE FROM ordrs', /Did you mean orders\?/],
    ['DROP INDEX nope', /no index called nope/],
  ] as [string, RegExp][]) assert.throws(() => run(sql, db), (e: unknown) => e instanceof SqlError && message.test(e.message), sql)
})
