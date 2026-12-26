import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_INDEXES, ROW_COUNTS, random, tiffin } from '../src/data/tiffin.ts'
import { SqlError, analyze, query } from '../src/engine/index.ts'
import type { Analysis } from '../src/engine/index.ts'
import { mergeSort } from '../src/engine/executor.ts'
import { walk } from '../src/engine/plan.ts'
import type { Plan } from '../src/engine/plan.ts'
import { EXAMPLES } from '../src/data/examples.ts'

const db = tiffin()
const last = (a: Analysis) => a.steps.at(-1)!
const nodes = <T extends Plan['op']>(a: Analysis, op: T) => [...walk(last(a).plan)].filter((p): p is Extract<Plan, { op: T }> => p.op === op)
const run = (sql: string) => analyze(sql, db, { advise: false })

test('the sample data is the same every time', () => {
  assert.deepEqual(Object.fromEntries([...db.tables].map(([name, t]) => [name, t.rows.length])), ROW_COUNTS)
  assert.deepEqual(tiffin().tables.get('orders')!.rows, db.tables.get('orders')!.rows)
})

test('the four-table example does thousands of times less work once optimized', () => {
  const a = run(EXAMPLES[0].sql)
  assert.ok(a.steps[0].work > 10_000_000)
  assert.ok(last(a).work < a.steps[0].work / 2000, `still ${last(a).work}`)
})

test('every example runs, returns rows and never ends up doing more work than it started with', () => {
  for (const { title, sql } of EXAMPLES) {
    const a = run(sql)
    assert.ok(a.rows.length, title)
    assert.ok(last(a).work <= a.steps[0].work, title)
    assert.ok(!last(a).stopped, title)
  }
})

test('a filter on the optional side of a LEFT JOIN stays above the join', () => {
  const a = run("SELECT c.id FROM customers c LEFT JOIN orders o ON o.customer_id = c.id AND o.amount > 900 WHERE o.id IS NULL OR o.status = 'refunded'")
  assert.equal(nodes(a, 'join')[0].type, 'left')
  assert.equal(nodes(a, 'filter').length, 1)
})

test('a LEFT JOIN turns into a JOIN only when NULL-filled rows can never survive', () => {
  const type = (where: string) => nodes(run(`SELECT c.id FROM customers c LEFT JOIN orders o ON o.customer_id = c.id WHERE ${where}`), 'join')[0].type
  assert.equal(type('o.amount > 100'), 'inner')
  assert.equal(type('o.id IS NOT NULL'), 'inner')
  assert.equal(type('NOT (o.amount > 100)'), 'inner')
  assert.equal(type('o.amount > 100 OR c.id = 1'), 'left')
  assert.equal(type('COALESCE(o.amount, 0) = 0'), 'left')
  // NULL AND FALSE is FALSE, so NOT makes it TRUE and the unmatched rows stay.
  assert.equal(type('NOT (o.amount > 100 AND c.id = 1)'), 'left')
})

test('conditions on GROUP BY columns run before grouping, but aggregate conditions do not', () => {
  const a = run("SELECT city, COUNT(*) FROM customers GROUP BY city HAVING city <> 'Pune' AND COUNT(*) > 5")
  assert.equal(nodes(a, 'filter').length, 1)
  assert.ok(nodes(a, 'scan')[0].filter)
  // With no GROUP BY there is always one group, and only HAVING can remove it.
  assert.deepEqual(query('SELECT COUNT(*) FROM customers HAVING 1 = 0', db).rows, [])
  assert.deepEqual(analyze('SELECT COUNT(*) FROM customers HAVING 1 = 0', db, { disabled: new Set(['fold']) }).rows, [])
  assert.deepEqual(query('SELECT COUNT(*) FROM customers WHERE 1 = 0', db).rows, [[0]])
})

test('NOT turns every comparison into its exact opposite, and NULL stays out of both', () => {
  const ids = (where: string) => query(`SELECT id FROM restaurants WHERE ${where} ORDER BY id`, db).rows.map(([id]) => id as number)
  const rated = ids('rating IS NOT NULL')
  assert.ok(rated.length < 80 && ids('rating = 4.1').length)
  for (const op of ['=', '<>', '<', '<=', '>', '>=']) {
    const [yes, no] = [ids(`rating ${op} 4.1`), ids(`NOT (rating ${op} 4.1)`)]
    assert.deepEqual([...yes, ...no].sort((a, b) => a - b), rated, op)
  }
})

test('merge sort is stable, correct and stays within its comparison limit', () => {
  const next = random(5)
  for (const n of [0, 1, 2, 3, 9, 64, 100, 777]) {
    const items = Array.from({ length: n }, (_, at) => ({ key: Math.floor(next() * 20), at }))
    let comparisons = 0
    const sorted = mergeSort(items, (a, b) => (comparisons++, a.key - b.key))
    assert.deepEqual(sorted, items.toSorted((a, b) => a.key - b.key || a.at - b.at))
    assert.ok(comparisons <= n * Math.ceil(Math.log2(Math.max(1, n))), `${comparisons} comparisons for ${n} items`)
  }
})

test('sorting with a heap and sorting everything agree, even on ties', () => {
  for (const sql of ['SELECT id FROM orders ORDER BY status LIMIT 40 OFFSET 7', 'SELECT id FROM customers ORDER BY city DESC, is_gold LIMIT 25']) {
    const heap = analyze(sql, db, { advise: false })
    const full = analyze(sql, db, { advise: false, disabled: new Set(['topN']) })
    assert.equal(last(heap).plan.op, 'project')
    assert.equal(nodes(heap, 'topN').length, 1)
    assert.equal(nodes(full, 'sort').length, 1)
    assert.deepEqual(heap.rows, full.rows)
  }
})

test('LIMIT stops reading as soon as it has enough rows', () => {
  const a = run('SELECT id FROM order_items LIMIT 5')
  assert.equal(a.rows.length, 5)
  assert.equal(last(a).work, 5)
})

test('estimates stay within a factor of two of what really happens on the examples', () => {
  for (const { title, sql } of EXAMPLES) {
    const step = last(run(sql))
    const expected = [...step.estimates.values()].reduce((sum, e) => sum + e.work, 0)
    const ratio = expected / step.work
    assert.ok(ratio > 0.5 && ratio < 2, `${title}: expected ${Math.round(expected)}, measured ${step.work}`)
  }
})

test('index advice is measured, and following it delivers what it promised', () => {
  const [first] = EXAMPLES
  const before = analyze(first.sql, db)
  const best = before.advice[0]
  assert.ok(best.work < last(before).work)
  const after = analyze(first.sql, db.withIndexes([...DEFAULT_INDEXES, best]))
  assert.equal(last(after).work, best.work)
  assert.deepEqual(after.rows, before.rows)
})

test('a function around an indexed column is pointed out', () => {
  assert.match(run("SELECT id FROM orders WHERE SUBSTR(placed_on, 1, 7) = '2026-03'").hints[0], /hides the index on orders\.placed_on/)
  assert.deepEqual(run("SELECT id FROM orders WHERE placed_on = '2026-03-01'").hints, [])
})

test('a plan that would run for too long is stopped, and the better plans still finish', () => {
  const a = analyze(EXAMPLES[0].sql, db, { budget: 100_000, advise: false })
  assert.ok(a.steps[0].stopped)
  assert.ok(!last(a).stopped)
  assert.ok(a.rows.length)
})

test('mistakes get an explanation and a position', () => {
  const cases: [string, RegExp, string | null][] = [
    ['SELECT nme FROM customers', /no table here has a column called nme\. Did you mean name\?/i, 'nme'],
    ['SELECT c.nme FROM customers c', /customers has no column called nme\. Did you mean name\?/, 'nme'],
    ['SELECT name FROM custmers', /no table called custmers\. Did you mean customers\?/, 'custmers'],
    ['SELECT id FROM orders o JOIN customers c ON o.customer_id = c.id', /id is in more than one table\. Write o\.id or c\.id/, 'id'],
    ['SELECT orders.id FROM orders o', /orders is called o here/, 'orders.id'],
    ['SELECT city, name FROM customers GROUP BY city', /Add it to GROUP BY/, 'name'],
    ['SELECT id FROM orders WHERE COUNT(*) > 1', /Use HAVING instead/, 'COUNT'],
    ["SELECT id FROM orders WHERE amount = 'big'", /Can't compare/, "= 'big'"],
    ['SELECT id FROM orders WHERE', /The query ends early/, ''],
    ['SELECT id FROM orders WHERE amount >', /The query ends early/, ''],
    ["SELECT id FROM orders WHERE status = 'delivered", /never closed/, "'delivered"],
    ['DELETE FROM orders', /Only SELECT/, 'DELETE'],
    ['SELECT * FROM (SELECT 1)', /Subqueries aren't supported/, '(SELECT'],
    ['SELECT SUM(name) FROM customers', /SUM needs numbers/, 'SUM'],
    ['SELECT NAMEOF(id) FROM customers', /no function called NAMEOF/, 'NAMEOF'],
    ['SELECT id FROM customers ORDER BY 4', /ORDER BY 4 points past the end/, null],
    ['SELECT toString FROM customers', /no table here has a column called tostring/i, 'toString'],
    ['SELECT id FROM customers constructor WHERE id = 1 2', /Expected the end of the query, but found "2"/, '2'],
  ]
  for (const [sql, message, at] of cases) {
    assert.throws(
      () => analyze(sql, db),
      (e: unknown) => {
        assert.ok(e instanceof SqlError, `${sql} threw ${e}`)
        assert.match(e.message, message)
        if (at !== null) assert.equal(e.pos, sql.lastIndexOf(at) === -1 || at === '' ? sql.length : at === '2' ? sql.length - 1 : sql.indexOf(at), sql)
        return true
      },
    )
  }
})
