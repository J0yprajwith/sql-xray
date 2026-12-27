import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_INDEXES, ROW_COUNTS, random, tiffin } from '../src/data/tiffin.ts'
import { RULES, SqlError, analyze, query } from '../src/engine/index.ts'
import type { Analysis } from '../src/engine/index.ts'
import { mergeSort } from '../src/engine/executor.ts'
import { walk } from '../src/engine/plan.ts'
import type { Plan } from '../src/engine/plan.ts'
import { EXAMPLES } from '../src/data/examples.ts'

const db = tiffin()
const last = (a: Analysis) => a.steps.at(-1)!
const nodes = <T extends Plan['op']>(a: Analysis, op: T) => [...walk(last(a).plan)].filter((p): p is Extract<Plan, { op: T }> => p.op === op)
const run = (sql: string) => analyze(sql, db, { advise: false })
const SLOW = EXAMPLES.find((e) => e.title === 'Four tables, written badly')!
const traces = EXAMPLES.map(({ title, sql }) => ({ title, trace: analyze(sql, db, { advise: false, budget: 15_000_000 }) }))

test('the sample data is the same every time', () => {
  assert.deepEqual(Object.fromEntries([...db.tables].map(([name, t]) => [name, t.rows.length])), ROW_COUNTS)
  assert.deepEqual(tiffin().tables.get('orders')!.rows, db.tables.get('orders')!.rows)
})

test('the four-table example does thousands of times less work once optimized', () => {
  const a = traces[EXAMPLES.indexOf(SLOW)].trace
  assert.ok(a.steps[0].work > 10_000_000)
  assert.ok(last(a).work < a.steps[0].work / 2000, `still ${last(a).work}`)
})

test('every example runs, returns rows and never ends up doing more work than it started with', () => {
  for (const { title, trace: a } of traces) {
    assert.ok(a.kind === 'query' ? a.rows.length : a.change!.rows.length, title)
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
  assert.equal(type('o.amount IS NOT 100'), 'left')
  assert.equal(agrees('SELECT c.id, o.id FROM customers c LEFT JOIN orders o ON o.customer_id = c.id AND o.amount > 2500 WHERE o.id IS NOT 7').rows.length, 500)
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

/** Every optimized plan has to agree with the plan as written. */
const agrees = (sql: string, options = {}) => {
  const a = analyze(sql, db, { advise: false, ...options })
  const plain = analyze(sql, db, { advise: false, disabled: new Set(RULES.map((r) => r.id)) })
  const key = (rows: Analysis['rows']) => rows.map((r) => JSON.stringify(r)).sort()
  assert.deepEqual(key(a.rows), key(plain.rows), sql)
  return a
}

test('EXISTS, IN and NOT EXISTS become joins that stop at the first match', () => {
  const type = (where: string) => nodes(agrees(`SELECT d.id FROM riders d WHERE ${where}`), 'join')[0]?.type
  assert.equal(type('EXISTS (SELECT 1 FROM orders o WHERE o.rider_id = d.id AND o.amount > 900)'), 'semi')
  assert.equal(type('NOT EXISTS (SELECT 1 FROM orders o WHERE o.rider_id = d.id AND o.amount > 900)'), 'anti')
  // For IN, running the subquery once and remembering its rows costs about the same, unless an index makes the join cheap.
  assert.equal(type('d.id IN (SELECT rider_id FROM orders)'), undefined)
  assert.equal(type('d.id IN (SELECT id FROM customers)'), 'semi')
  assert.equal(type('d.id NOT IN (SELECT id FROM customers)'), 'anti')
})

test('NOT IN only becomes a join when neither side can be NULL', () => {
  // rider_id has NULLs, and one NULL in the list means NOT IN is never true.
  const risky = agrees('SELECT d.id FROM riders d WHERE d.id NOT IN (SELECT rider_id FROM orders WHERE amount > 1500)')
  assert.equal(risky.rows.length, 0)
  assert.equal(nodes(risky, 'join').length, 0)
  assert.ok(nodes(risky, 'apply')[0].once)
  const indexed = db.withIndexes([{ table: 'orders', column: 'rider_id' }])
  const type = (sub: string) => nodes(analyze(`SELECT d.id FROM riders d WHERE d.id NOT IN (${sub})`, indexed, { advise: false }), 'join')[0]?.type
  assert.equal(type('SELECT rider_id FROM orders'), undefined)
  assert.equal(type('SELECT rider_id FROM orders WHERE rider_id IS NOT NULL'), 'anti')
})

test('one aggregate per outer row becomes one grouped join, and COUNT is still 0 for no rows', () => {
  const a = agrees('SELECT c.id, (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.id) AS n, (SELECT MAX(amount) FROM orders o WHERE o.customer_id = c.id) AS top FROM customers c')
  assert.equal(nodes(a, 'apply').length, 0)
  assert.equal(nodes(a, 'aggregate').length, 2)
  const never = a.rows.filter((r) => r[2] === null)
  assert.equal(never.length, 23)
  assert.ok(never.every((r) => r[1] === 0))
})

test('a subquery tied to the outer row by anything but equality is left alone', () => {
  const a = agrees('SELECT d.id, (SELECT COUNT(*) FROM riders e WHERE e.id <= d.id) AS so_far FROM riders d')
  assert.equal(nodes(a, 'apply').length, 1)
  assert.deepEqual(a.rows.slice(0, 3), [[1, 1], [2, 2], [3, 3]])
  // The ON of a LEFT JOIN decides what gets NULLs, so a condition can't be taken out of it either.
  const b = agrees('SELECT d.id FROM riders d WHERE EXISTS (SELECT 1 FROM restaurants r LEFT JOIN orders o ON o.restaurant_id = r.id AND o.rider_id = d.id WHERE o.id IS NULL)')
  assert.equal(b.rows.length, 60)
})

test('a subquery stays a subquery when a few index lookups are cheaper than a join', () => {
  const indexed = db.withIndexes([...DEFAULT_INDEXES, { table: 'orders', column: 'customer_id' }])
  const sql = (id: string) => `SELECT c.id, (SELECT SUM(amount) FROM orders o WHERE o.customer_id = c.id) FROM customers c WHERE ${id}`
  assert.equal(nodes(analyze(sql('c.id = 7'), indexed, { advise: false }), 'apply').length, 1)
  assert.equal(nodes(analyze(sql('c.id > 7'), db, { advise: false }), 'apply').length, 0)
})

test('subqueries can be nested, and see every query around them', () => {
  const { rows } = query(`
    SELECT c.id FROM customers c
    WHERE EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.id
                  AND NOT EXISTS (SELECT 1 FROM restaurants r WHERE r.id = o.restaurant_id AND r.city = c.city))`, db)
  assert.deepEqual(rows, []) // the data only has orders from a restaurant in the customer's own city
})

test('the same alias can be used at every level without getting mixed up', () => {
  assert.ok(agrees("SELECT o.id FROM orders o WHERE o.amount = (SELECT MAX(o.amount) FROM orders o WHERE o.status = 'cancelled')").rows.length > 0)
  assert.ok(agrees('SELECT t.id FROM customers t JOIN (SELECT t.customer_id FROM orders t WHERE t.amount > 1500) x ON x.customer_id = t.id').rows.length > 0)
  assert.ok(agrees('SELECT t.id FROM riders t WHERE EXISTS (SELECT 1 FROM orders t WHERE t.amount > 2500) AND t.id IN (SELECT t.id FROM customers t WHERE t.is_gold = 1)').rows.length > 0)
})

test('NULL never joins to NULL, whichever algorithm is used', () => {
  for (const on of ['a.rating = b.rating', 'a.rating = b.rating AND a.city = b.city']) {
    assert.equal(nodes(agrees(`SELECT a.id, b.id FROM restaurants a JOIN restaurants b ON ${on}`), 'join')[0].algo, 'hash')
  }
})

test('reordering joins keeps conditions on a single table, even when filters were not moved early', () => {
  const a = agrees("SELECT i.id FROM order_items i JOIN orders o ON o.id = i.order_id JOIN customers c ON c.id = o.customer_id AND c.city = 'Pune'", { disabled: new Set(['push']) })
  assert.ok(a.steps.some((s) => s.id === 'reorder'))
})

test('filters reach the tables inside a subquery in FROM, WITH and UNION', () => {
  const filters = (sql: string) => nodes(agrees(sql), 'scan').filter((s) => s.filter).length
  assert.equal(filters("SELECT * FROM (SELECT city, name FROM customers) t WHERE city = 'Pune'"), 1)
  assert.equal(filters("WITH t AS (SELECT city, COUNT(*) AS n FROM customers GROUP BY city) SELECT * FROM t WHERE city = 'Pune' AND n > 3"), 1)
  assert.equal(filters("SELECT * FROM (SELECT city FROM customers UNION ALL SELECT city FROM riders) t WHERE city = 'Pune'"), 2)
  // A LIMIT inside has already chosen its rows, so nothing may be filtered before it.
  assert.equal(filters("SELECT * FROM (SELECT id, city FROM customers ORDER BY id LIMIT 50) t WHERE city = 'Pune'"), 0)
})

test('a constant from the optional side of an outer join is still NULL when nothing matched', () => {
  const a = agrees('SELECT d.id, t.found FROM riders d LEFT JOIN (SELECT rider_id, 1 AS found FROM orders WHERE amount > 2500) t ON t.rider_id = d.id')
  assert.ok(a.rows.some((r) => r[1] === null) && a.rows.some((r) => r[1] === 1))
})

test('RIGHT and FULL JOIN keep the rows they should, and get simpler when a filter allows it', () => {
  const shape = (sql: string) => nodes(agrees(sql), 'join')[0].type
  const from = 'SELECT r.id, d.id FROM restaurants r FULL JOIN riders d ON d.id = r.id'
  assert.equal(shape(from), 'full')
  assert.equal(shape(`${from} WHERE r.id < 70`), 'left')
  assert.equal(shape(`${from} WHERE d.id < 50`), 'left')
  assert.equal(shape(`${from} WHERE d.id < 50 AND r.id > 3`), 'inner')
  assert.equal(query('SELECT r.id, d.id FROM riders d RIGHT JOIN restaurants r ON d.id = r.id', db).rows.length, 80)
})

test('window functions are worked out before filters that need them, and after filters on whole partitions', () => {
  const a = agrees("SELECT * FROM (SELECT id, city, ROW_NUMBER() OVER (PARTITION BY city ORDER BY id) AS n FROM customers) t WHERE city = 'Pune' AND n <= 2")
  assert.equal(a.rows.length, 2)
  assert.equal(nodes(a, 'filter').length, 1)
  assert.ok(nodes(a, 'scan')[0].filter)
  const b = agrees('SELECT * FROM (SELECT id, city, SUM(id) OVER (PARTITION BY city) AS total FROM customers) t WHERE id < 10')
  assert.equal(nodes(b, 'scan')[0].filter, null, 'dropping rows early would change the totals')
})

test('window frames count rows, and ties share a running total', () => {
  const { rows } = query(`
    SELECT v, SUM(v) OVER (ORDER BY v), SUM(v) OVER (ORDER BY v ROWS UNBOUNDED PRECEDING),
           SUM(v) OVER (ORDER BY v ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING), LAG(v, 1, 0) OVER (ORDER BY v),
           RANK() OVER (ORDER BY v), DENSE_RANK() OVER (ORDER BY v), NTILE(3) OVER (ORDER BY v)
    FROM (SELECT 1 AS v UNION ALL SELECT 2 UNION ALL SELECT 2 UNION ALL SELECT 5) t ORDER BY v`, db)
  assert.deepEqual(rows, [[1, 1, 1, 3, 0, 1, 1, 1], [2, 5, 3, 5, 1, 2, 2, 1], [2, 5, 5, 9, 2, 2, 2, 2], [5, 10, 10, 7, 2, 4, 3, 3]])
})

test('what nothing uses is never worked out', () => {
  const a = agrees('SELECT t.id FROM (SELECT id, RANK() OVER (ORDER BY city) AS place, (SELECT COUNT(*) FROM orders) AS n FROM customers) t')
  assert.equal(nodes(a, 'window').length + nodes(a, 'apply').length, 0)
})

test('OR uses an index for each part, and finds each row once', () => {
  const a = agrees("SELECT id FROM orders WHERE id = 5 OR (placed_on = '2026-03-01' AND amount > 100) OR id < 8")
  assert.equal(nodes(a, 'indexUnion')[0].ranges.length, 3)
  assert.ok(last(a).work < 40)
  // One part without an index means the whole table has to be read anyway.
  assert.equal(nodes(agrees("SELECT id FROM orders WHERE id = 5 OR status = 'refunded'"), 'indexUnion').length, 0)
})

test('the join order can start from the table that is already sorted', () => {
  const sql = 'SELECT o.id, c.name FROM customers c JOIN orders o ON o.customer_id = c.id JOIN restaurants r ON r.id = o.restaurant_id ORDER BY o.id DESC LIMIT 5'
  const a = agrees(sql)
  assert.equal(nodes(a, 'indexScan')[0]?.alias, 'o')
  assert.ok(last(a).work < 60, `still ${last(a).work}`)
  assert.deepEqual(a.rows.map((r) => r[0]), [2400, 2399, 2398, 2397, 2396])
})

test('a subquery in the ON of an outer join runs on the one side it needs, or for each pair if it needs both', () => {
  const plan = (on: string) => agrees(`SELECT d.id, r.id FROM riders d LEFT JOIN restaurants r ON r.city = d.city AND ${on}`)
  assert.ok(nodes(plan('r.rating > (SELECT AVG(rating) FROM restaurants)'), 'apply')[0].once)
  assert.equal(nodes(plan('EXISTS (SELECT 1 FROM orders o WHERE o.rider_id = d.id AND o.restaurant_id = r.id)'), 'join')[0].pair?.length, 1)
})

test('a recursive query stops when nothing new turns up, or when it has enough', () => {
  // With a budget, a mistake here shows up as a wrong answer instead of a test that never ends.
  const rows = (sql: string) => analyze(sql, db, { budget: 1000, advise: false }).rows
  assert.deepEqual(rows('WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 4) SELECT x FROM n'), [[1], [2], [3], [4]])
  assert.deepEqual(rows('WITH RECURSIVE n(x) AS (SELECT 1 UNION SELECT (x * 2) % 7 FROM n) SELECT x FROM n'), [[1], [2], [4]])
  assert.deepEqual(rows('WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT x FROM n LIMIT 3'), [[1], [2], [3]])
  assert.ok(analyze('WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT COUNT(*) FROM n', db, { budget: 10_000 }).steps.every((s) => s.stopped), 'one that never ends is stopped')
})

test('joining on USING shows the shared column once, and never loses it', () => {
  const names = (sql: string) => query(sql, db).columns.map((c) => c.name).join()
  assert.equal(names('SELECT * FROM riders JOIN restaurants USING (city)'), 'id,name,city,vehicle,id,name,cuisine,rating')
  assert.equal(query('SELECT COUNT(*) FROM (SELECT DISTINCT city FROM customers WHERE id < 9) a FULL JOIN (SELECT DISTINCT city FROM riders) b USING (city) WHERE city IS NULL', db).rows[0][0], 0)
})

test('dates follow the calendar', () => {
  const [row] = query("SELECT DATE('2026-01-31', '+1 month'), DATE('2024-02-28', '+1 day'), DATE('2026-03-15', 'start of month', '-1 day'), DATE('not a date'), STRFTIME('%W', '2026-01-04')", db).rows
  assert.deepEqual(row, ['2026-03-03', '2024-02-29', '2026-02-28', null, '00'])
})

test('IN looks up each value in an index', () => {
  const a = agrees('SELECT id, amount FROM orders WHERE id IN (5, 900, 5, NULL, 99999)')
  assert.equal(nodes(a, 'indexScan')[0].points?.length, 5)
  assert.equal(a.rows.length, 2)
  assert.ok(last(a).work < 15)
})

test('an index in the right order replaces a sort, and LIMIT stops it early', () => {
  const order = (sql: string) => nodes(agrees(sql), 'indexScan')[0]
  const latest = run('SELECT id, placed_on FROM orders ORDER BY placed_on DESC LIMIT 5')
  assert.ok(last(latest).work < 10)
  assert.equal(nodes(latest, 'sort').length + nodes(latest, 'topN').length, 0)
  assert.deepEqual(latest.rows.map((r) => r[1]), analyze('SELECT id, placed_on FROM orders ORDER BY placed_on DESC LIMIT 5', db, { disabled: new Set(['order']) }).rows.map((r) => r[1]))
  assert.equal(order('SELECT id FROM orders ORDER BY id DESC')?.reverse, true)
  // Ids are unique, so nothing after them in the ORDER BY can matter. Dates repeat, so the second key does.
  assert.equal(order('SELECT id FROM orders ORDER BY id, amount DESC')?.column, 'id')
  assert.equal(order('SELECT id FROM orders ORDER BY placed_on, amount DESC, id'), undefined)
})

test("an index can't replace a sort when its column has NULLs, because they aren't in the tree", () => {
  const indexed = db.withIndexes([{ table: 'orders', column: 'rider_id' }])
  const run = (sql: string) => analyze(sql, indexed, { advise: false })
  assert.equal(run('SELECT rider_id FROM orders ORDER BY rider_id LIMIT 3').rows[0][0], null)
  assert.equal(nodes(run('SELECT rider_id FROM orders WHERE rider_id > 2 ORDER BY rider_id LIMIT 3'), 'indexScan').length, 1)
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
  assert.deepEqual(query('SELECT id FROM riders ORDER BY id LIMIT 3, 2', db).rows, [[4], [5]])
  const a = run('SELECT id FROM order_items LIMIT 5')
  assert.equal(a.rows.length, 5)
  assert.equal(last(a).work, 5)
})

test('the "Try this" tips do what they promise', () => {
  const example = (title: string) => EXAMPLES.find((e) => e.title === title)!.sql
  // Every order id up to 2400 exists.
  const one = example('What happened to order 1200?')
  for (const id of [1, 2400]) assert.equal(run(one.replace('1200', String(id))).rows.length, 1)
  // An index on city saves almost all the work.
  const city = analyze(example('Which customers live in Jamshedpur?'), db)
  assert.equal(`${city.advice[0].table}.${city.advice[0].column}`, 'customers.city')
  assert.ok(city.advice[0].work * 10 < last(city).work)
  // Without DESC the smallest orders come first.
  const smallest = Math.min(...db.tables.get('orders')!.rows.map((r) => r![6] as number))
  assert.equal(run(example('What are the five biggest orders?').replace(' DESC', '')).rows[0][2], smallest)
  // City and cuisine can be swapped.
  assert.equal(run(example('Which city brings in the most money?').replaceAll('restaurants.city', 'restaurants.cuisine')).rows[0][0], 'Biryani')
  // Comparing the bare date gives the same answer and brings the index back.
  const hidden = example('One month, hiding the index')
  const bare = hidden.replace(/WHERE .*/, "WHERE placed_on BETWEEN '2026-03-01' AND '2026-03-31'")
  assert.deepEqual(run(bare).rows, run(hidden).rows)
  assert.ok(last(run(bare)).work * 3 < last(run(hidden)).work)
})

test('estimates stay within a factor of two of what really happens on the examples', () => {
  for (const { title, trace } of traces) {
    const step = last(trace)
    const expected = [...step.estimates.values()].reduce((sum, e) => sum + e.work, 0)
    const ratio = expected / step.work
    assert.ok(ratio > 0.5 && ratio < 2, `${title}: expected ${Math.round(expected)}, measured ${step.work}`)
  }
})

test('index advice is measured, and following it delivers what it promised', () => {
  const first = SLOW
  const budget = 100_000 // the plan as written doesn't matter here, so don't wait for it
  const before = analyze(first.sql, db, { budget })
  const best = before.advice[0]
  assert.ok(best.work < last(before).work)
  const after = analyze(first.sql, db.withIndexes([...DEFAULT_INDEXES, best]), { budget })
  assert.equal(last(after).work, best.work)
  assert.deepEqual(after.rows, before.rows)
})

test('a function around an indexed column is pointed out', () => {
  assert.match(run("SELECT id FROM orders WHERE SUBSTR(placed_on, 1, 7) = '2026-03'").hints[0], /hides the index on orders\.placed_on/)
  assert.deepEqual(run("SELECT id FROM orders WHERE placed_on = '2026-03-01'").hints, [])
})

test('a plan that would run for too long is stopped, and the better plans still finish', () => {
  const a = analyze(SLOW.sql, db, { budget: 100_000, advise: false })
  assert.ok(a.steps[0].stopped)
  assert.ok(!last(a).stopped)
  assert.ok(a.rows.length)
})

test('mistakes get an explanation and a position', () => {
  const cases: [string, RegExp, string | null][] = [
    ['SELECT placed FROM orders', /Did you mean placed_on\?/, 'placed'],
    ['SELECT nme FROM customers', /no table here has a column called nme\. Did you mean name\?/i, 'nme'],
    ['SELECT c.nme FROM customers c', /customers has no column called nme\. Did you mean name\?/, 'nme'],
    ['SELECT name FROM custmers', /no table called custmers\. Did you mean customers\?/, 'custmers'],
    ['SELECT id FROM orders o JOIN customers c ON o.customer_id = c.id', /id is in more than one table\. Write o\.id or c\.id/, 'id'],
    ['SELECT orders.id FROM orders o', /orders is called o here/, 'orders.id'],
    ['SELECT city, name FROM customers GROUP BY city', /Add it to GROUP BY/, 'name'],
    ['SELECT c.id, o.amount FROM customers c JOIN orders o ON o.customer_id = c.id GROUP BY c.id', /amount has many values per group/, 'o.amount'],
    ['SELECT id FROM orders WHERE COUNT(*) > 1', /Use HAVING instead/, 'COUNT'],
    ["SELECT id FROM orders WHERE amount = 'big'", /Can't compare/, "= 'big'"],
    ['SELECT id FROM orders WHERE', /The query ends early/, ''],
    ['SELECT id FROM orders WHERE amount >', /The query ends early/, ''],
    ["SELECT id FROM orders WHERE status = 'delivered", /never closed/, "'delivered"],
    ['MERGE INTO orders', /Run an UPDATE for the rows that exist, then INSERT the others/, 'MERGE'],
    ['HELLO orders', /A query starts with SELECT, WITH, INSERT, UPDATE, DELETE, CREATE, ALTER or DROP/, 'HELLO'],
    ['SELECT id FROM orders o JOIN riders d USING (name)', /isn't on the left/, 'riders'],
    ['WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT a.x + b.x FROM n a JOIN n b ON a.x = b.x) SELECT * FROM n', /has to read n exactly once, and this one reads it 2 times/, 'UNION'],
    ['SELECT SUM(id) OVER (ORDER BY city RANGE 2 PRECEDING) FROM riders', /RANGE with a number needs exactly one ORDER BY column/, 'SUM'],
    ['SELECT RANK() OVER w FROM riders', /There's no window called w/, null],
    ['SELECT 1 UNION SELECT 1, 2', /UNION needs the same number of columns on both sides, but the first has 1 and the second has 2/, 'UNION'],
    ['SELECT id FROM orders ORDER BY id UNION SELECT id FROM riders', /ORDER BY and LIMIT go at the very end/, 'UNION'],
    ['SELECT city FROM riders UNION SELECT city FROM customers ORDER BY name', /you can only sort by a column of the result: city/, 'name'],
    ['SELECT id FROM orders WHERE amount > (SELECT id, amount FROM orders)', /has to return one column, but this one returns 2/, '(SELECT'],
    ['SELECT id FROM orders o WHERE EXISTS (SELECT 1 FROM riders d WHERE d.id = o.ridr_id)', /orders has no column called ridr_id\. Did you mean rider_id\?/, 'ridr_id'],
    ['SELECT id FROM orders WHERE ROW_NUMBER() OVER (ORDER BY id) = 1', /Put this query in FROM/, 'ROW_NUMBER'],
    ['SELECT RANK() FROM orders', /RANK needs a window/, 'RANK'],
    ['SELECT ROW_NUMBER() OVER () FROM orders', /needs an ORDER BY inside OVER/, 'ROW_NUMBER'],
    ['SELECT city, (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.id) FROM customers c GROUP BY city', /c\.id, which has many values per group/, '(SELECT'],
    ['WITH a AS (SELECT 1), a AS (SELECT 2) SELECT * FROM a', /WITH defines a twice/, null],
    ['SELECT SUM(name) FROM customers', /SUM needs numbers/, 'SUM'],
    ['SELECT 9007199254740993', /can't be kept exactly/, '9007'],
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
        if (at !== null) assert.equal(e.pos, sql.lastIndexOf(at) === -1 || at === '' ? sql.length : at === '2' ? sql.length - 1 : at === 'UNION' || at === 'ridr_id' || at === 'name' ? sql.lastIndexOf(at) : sql.indexOf(at), sql)
        return true
      },
    )
  }
})
