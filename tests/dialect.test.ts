import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { COLUMNS, generate, tiffin } from '../src/data/tiffin.ts'
import type { Row } from '../src/engine/ast.ts'
import { bind } from '../src/engine/binder.ts'
import { execute } from '../src/engine/executor.ts'
import { SqlError, analyze, query, run, splitStatements } from '../src/engine/index.ts'
import { optimize } from '../src/engine/optimizer.ts'
import { parse } from '../src/engine/parser.ts'

const db = tiffin()
const value = (expression: string) => query(`SELECT ${expression}`, db).rows[0][0]

/** Each expected value is what PostgreSQL 16 or MariaDB 10.11 answered. */
test('functions from other databases give the answers those databases give', () => {
  const cases: [string, string | number | null][] = [
    // Text
    ["LEFT('hello', 3)", 'hel'], ["LEFT('hello', -2)", 'hel'], ["RIGHT('hello', 3)", 'llo'], ["RIGHT('hello', -2)", 'llo'],
    ["LPAD('7', 3, '0')", '007'], ["LPAD('hello', 3, 'x')", 'hel'], ["RPAD('ab', 5, 'xy')", 'abxyx'], ["REPEAT('ab', 3)", 'ababab'], ["REVERSE('abc')", 'cba'],
    ["CONCAT('a', NULL, 5)", 'a5'], ["CONCAT_WS('-', 'a', NULL, 'b')", 'a-b'], ["INITCAP('hello big WORLD')", 'Hello Big World'],
    ["SPLIT_PART('a,b,c', ',', 2)", 'b'], ["SPLIT_PART('a,b,c', ',', 9)", ''], ["SUBSTRING_INDEX('a.b.c', '.', -2)", 'b.c'],
    ["SUBSTRING('hello' FROM 2 FOR 3)", 'ell'], ["POSITION('l' IN 'hello')", 3], ["STRPOS('hello', 'l')", 3], ["LOCATE('l', 'hello')", 3], ["CHARINDEX('l', 'hello')", 3],
    ["TRIM(BOTH 'x' FROM 'xxaxx')", 'a'], ["TRIM(LEADING '0' FROM '0070')", '70'], ["LEN('abc')", 3], ["STUFF('hello', 2, 3, 'XY')", 'hXYo'],
    ["REGEXP_REPLACE('a1b22', '[0-9]+', '#', 'g')", 'a#b#'], ["'Hello' ~ '^h'", 0], ["'Hello' ~* '^h'", 1], ["'Hello' REGEXP '^h'", 1], ["'a1' ~ '^[[:alpha:]][[:digit:]]$'", 1],
    // Numbers
    ['POWER(2, 10)', 1024], ['SQRT(16)', 4], ['SQRT(-1)', null], ['MOD(17, 5)', 2], ['17 MOD 5', 2], ['7.5 % 2', 1.5], ['7 DIV 2', 3], ['TRUNC(-2.567, 1)', -2.5], ['CEILING(2.1)', 3], ['LOG(2, 8)', 3],
    ['GREATEST(3, 9, 4)', 9], ['LEAST(3, 9, 4)', 3], ['FORMAT(1234567.891, 2)', '1,234,567.89'],
    // Types
    ["'12'::int + 1", 13], ["CAST('12' AS DECIMAL(10, 2))", 12], ['CAST(2.567 AS DECIMAL(10, 1))', 2.6], ["CONVERT('12', SIGNED) + 1", 13], ["CONVERT(INT, '12') + 1", 13], ["CAST('2026-03-15 10:20' AS DATE)", '2026-03-15'],
    // Choices
    ["IF(1 > 2, 'a', 'b')", 'b'], ['ISNULL(NULL)', 1], ['ISNULL(NULL, 7)', 7], ['NVL(NULL, 7)', 7], ["NVL2(1, 'a', 'b')", 'a'], ['NULL <=> NULL', 1], ['1 <=> NULL', 0],
    ["CASE WHEN 5 = '5' THEN 'same' END", 'same'], ["COALESCE(NULL, 3, 'none')", '3'],
    // Dates
    ["EXTRACT(QUARTER FROM DATE '2026-07-15')", 3], ["EXTRACT(WEEK FROM DATE '2027-01-03')", 53], ["EXTRACT(DOW FROM DATE '2027-01-03')", 0], ["EXTRACT(ISODOW FROM DATE '2027-01-03')", 7],
    ["DATE_PART('month', DATE '2026-07-15')", 7], ["DAYOFWEEK('2027-01-03')", 1], ["WEEKDAY('2027-01-03')", 6], ["MONTHNAME('2026-07-15')", 'July'], ["DAYNAME('2027-01-03')", 'Sunday'],
    ["DATE_TRUNC('month', '2026-07-15 18:30:00')", '2026-07-01'], ["DATE_TRUNC('hour', '2026-07-15 18:30:00')", '2026-07-15 18:00:00'], ["DATE_TRUNC('week', '2027-01-03')", '2026-12-28'],
    ["DATE '2026-01-31' + INTERVAL '1 month'", '2026-02-28'], ["DATE_ADD('2024-02-29', INTERVAL 1 YEAR)", '2025-02-28'], ["DATE_SUB('2026-03-01', INTERVAL 1 DAY)", '2026-02-28'],
    ["'2026-07-15' - INTERVAL '1 year 2 months'", '2025-05-15'], ["DATEADD(day, 7, '2026-12-28')", '2027-01-04'], ["DATE '2026-03-31' - 7", '2026-03-24'], ["DATE '2026-03-31' - DATE '2026-03-01'", 30],
    ["DATEDIFF('2026-03-31', '2026-03-01')", 30], ["DATEDIFF(month, '2025-12-31', '2026-01-01')", 1], ["TIMESTAMPDIFF(MONTH, '2025-12-31', '2026-01-01')", 0], ["TIMESTAMPDIFF(YEAR, '2024-02-29', '2025-02-28')", 1], ["LAST_DAY('2024-02-10')", '2024-02-29'],
    ["DATE_FORMAT('2026-03-05 18:05:09', '%W %D %M %y, %l:%i %p')", 'Thursday 5th March 26, 6:05 PM'], ["TO_CHAR(DATE '2026-03-05', 'DD Mon YYYY, Dy')", '05 Mar 2026, Thu'], ["FORMAT('2026-03-05 18:05:09', 'yyyy-MM-dd HH:mm')", '2026-03-05 18:05'],
    ["TO_DATE('17-11-1981', 'DD-MM-YYYY')", '1981-11-17'], ["STR_TO_DATE('17/11/2025', '%d/%m/%Y')", '2025-11-17'], ["TO_DATE('31-04-2025', 'DD-MM-YYYY')", null],
  ]
  for (const [expression, expected] of cases) assert.deepEqual(value(expression), expected, expression)
  assert.match(String(value('CURRENT_DATE')), /^\d{4}-\d\d-\d\d$/)
  assert.match(String(value('NOW()')), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/)
})

test('dates with a time zone, times alone and seconds since 1970 are read like SQLite does', () => {
  const sqlite = new DatabaseSync(':memory:')
  for (const e of [
    "DATE('2026-01-15T10:20:30Z')", "DATETIME('2026-01-15 02:20:30+05:30')", "DATETIME('2026-01-15T10:20:30.250-03:00')", "TIME('10:20')", "DATETIME(1700000000, 'unixepoch')", "DATE('2026-01-15', 'start of month', '+1 month', '-1 day')",
    "STRFTIME('%d/%m %H:%M:%f|%j|%w|%u|%W|%U|%V|%G|%e|%I|%p|%k|%l|%R|%s|%%', '2026-01-04 09:05:07.250')", "DATE('nonsense')", "DATE('2026-13-01')", "DATE(2461000.5)",
    "'É' LIKE 'é'", "'😀' LIKE '_'", "'a.c' LIKE 'A.C'", "'abc' LIKE 'a.c'", "'50%' LIKE '50\\%' ESCAPE '\\'",
  ]) assert.deepEqual(value(e), sqlite.prepare(`SELECT ${e} AS v`).get()!.v, e)
})

/** Runs a query here at every stage of optimization, and its SQLite version there. */
test('syntax from other databases means the same at every stage of optimization', () => {
  const data = generate(3, { customers: 60, restaurants: 16, riders: 8, orders: 200 })
  const small = tiffin(undefined, data)
  const sqlite = new DatabaseSync(':memory:')
  for (const [table, rows] of Object.entries(data)) {
    sqlite.exec(`CREATE TABLE ${table} (${COLUMNS[table].map((c) => `${c.name} ${c.type}`).join(', ')})`)
    const insert = sqlite.prepare(`INSERT INTO ${table} VALUES (${COLUMNS[table].map(() => '?').join(', ')})`)
    for (const row of rows) insert.run(...row)
  }
  const text = (rows: Row[]) => rows.map((r) => r.map((v) => (typeof v === 'number' ? v.toPrecision(9) : String(v))).join('|'))
  const cases: [string, string?][] = [
    ['SELECT TOP 5 name FROM customers ORDER BY name, id', 'SELECT name FROM customers ORDER BY name, id LIMIT 5'],
    ['SELECT id FROM orders ORDER BY id OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY', 'SELECT id FROM orders ORDER BY id LIMIT 5 OFFSET 10'],
    ['SELECT id FROM orders ORDER BY id OFFSET 190', 'SELECT id FROM orders ORDER BY id LIMIT -1 OFFSET 190'],
    ["SELECT [name] FROM dbo.customers WITH (NOLOCK) WHERE name ILIKE '%SHA%' ORDER BY customers.id", "SELECT name FROM customers WHERE name LIKE '%sha%' ORDER BY id"],
    ['SELECT id FROM customers WHERE id = ANY (SELECT customer_id FROM orders) ORDER BY id', 'SELECT id FROM customers WHERE id IN (SELECT customer_id FROM orders) ORDER BY id'],
    ['SELECT id FROM customers WHERE id <> ALL (SELECT customer_id FROM orders) ORDER BY id', 'SELECT id FROM customers WHERE id NOT IN (SELECT customer_id FROM orders) ORDER BY id'],
    ['SELECT id FROM orders WHERE (customer_id, amount) IN (SELECT customer_id, MAX(amount) FROM orders GROUP BY customer_id) ORDER BY id'],
    ["SELECT id FROM restaurants WHERE (city, cuisine) IN (VALUES ('Pune', 'Biryani'), ('Delhi', 'Chinese'), ('Mumbai', 'Street')) ORDER BY id"],
    ['SELECT id FROM orders o WHERE (o.customer_id, o.amount) IN (SELECT p.customer_id, p.amount FROM orders p WHERE p.id <> o.id) ORDER BY id'],
    ["SELECT id FROM orders WHERE (status, customer_id) = ('delivered', 3) ORDER BY id"],
    ['SELECT c.id, c.name, COUNT(*) FROM customers c JOIN orders o ON o.customer_id = c.id GROUP BY c.id HAVING COUNT(*) > 2 ORDER BY c.name, c.id'],
    ['SELECT o.id, c.name, r.name FROM ((orders o JOIN customers c ON c.id = o.customer_id) JOIN restaurants r ON r.id = o.restaurant_id) WHERE o.amount > 500 ORDER BY o.id'],
    ['(SELECT id FROM orders ORDER BY amount DESC, id LIMIT 3) UNION ALL (SELECT id FROM riders ORDER BY id LIMIT 2) ORDER BY 1', 'SELECT * FROM (SELECT id FROM orders ORDER BY amount DESC, id LIMIT 3) UNION ALL SELECT * FROM (SELECT id FROM riders ORDER BY id LIMIT 2) ORDER BY 1'],
    ["SELECT id FROM orders WHERE id = '12' OR customer_id IN ('3', '4') ORDER BY id", 'SELECT id FROM orders WHERE id = 12 OR customer_id IN (3, 4) ORDER BY id'],
    ["SELECT SUM(status = 'delivered'), AVG(amount > 500) FROM orders"],
    ['SELECT COALESCE(rider_id, \'none\') AS r, COUNT(*) FROM orders GROUP BY r ORDER BY r', "SELECT COALESCE(CAST(rider_id AS TEXT), 'none') AS r, COUNT(*) FROM orders GROUP BY r ORDER BY r"],
    ['SELECT status, city, COUNT(*) FROM orders o JOIN customers c ON c.id = o.customer_id GROUP BY ROLLUP (status, city) ORDER BY 1, 2',
      'SELECT status, city, COUNT(*) FROM orders o JOIN customers c ON c.id = o.customer_id GROUP BY 1, 2 UNION ALL SELECT status, NULL, COUNT(*) FROM orders GROUP BY 1 UNION ALL SELECT NULL, NULL, COUNT(*) FROM orders ORDER BY 1, 2'],
    ['SELECT city, cuisine, COUNT(*) AS n FROM restaurants GROUP BY GROUPING SETS ((city), (cuisine)) ORDER BY 1, 2', 'SELECT city, NULL AS cuisine, COUNT(*) FROM restaurants GROUP BY city UNION ALL SELECT NULL, cuisine, COUNT(*) FROM restaurants GROUP BY cuisine ORDER BY 1, 2'],
    ['SELECT city, GROUP_CONCAT(id) FROM restaurants GROUP BY city ORDER BY city', 'SELECT city, GROUP_CONCAT(id ORDER BY id) FROM restaurants GROUP BY city ORDER BY city'],
    ["SELECT city, GROUP_CONCAT(name ORDER BY id DESC SEPARATOR '; ') FROM riders GROUP BY city ORDER BY city", "SELECT city, GROUP_CONCAT(name, '; ' ORDER BY id DESC) FROM riders GROUP BY city ORDER BY city"],
    ['WITH big AS (SELECT * FROM orders WHERE amount > 500) SELECT COUNT(*) FROM big MINUS SELECT 0', 'SELECT COUNT(*) FROM orders WHERE amount > 500'],
    ['SELECT t.b, t.a FROM (VALUES (1, 2), (3, 4)) AS t(a, b) ORDER BY 1', 'SELECT 2, 1 UNION ALL SELECT 4, 3'],
    ['SELECT COUNT(*) FROM (SELECT DISTINCT city FROM customers)'],
  ]
  for (const [sql, same = sql] of cases) {
    const statement = sqlite.prepare(same)
    statement.setReturnArrays(true)
    const expected = text(statement.all() as unknown as Row[])
    for (const step of optimize(bind(parse(sql), small).plan, small)) assert.deepEqual(text(execute(step.plan, small).rows), expected, `${sql}\nafter ${step.id}`)
  }
})

test('how far numbers are spread out matches PostgreSQL', () => {
  const v = '(VALUES (1, 5), (1, 7), (1, NULL), (2, 10), (2, 1), (2, 4), (2, 90), (3, NULL), (4, 3)) AS t(k, x)'
  const by = (e: string) => query(`SELECT ${e} FROM ${v} GROUP BY k ORDER BY k`, db).rows.map(([n]) => (n === null ? null : Number((n as number).toPrecision(8))))
  assert.deepEqual(by('STDDEV(x)'), [1.4142136, 42.664388, null, null])
  assert.deepEqual(by('VAR_POP(x)'), [1, 1365.1875, null, 0])
  assert.deepEqual(by('MEDIAN(x)'), [6, 7, null, 3])
  assert.deepEqual(by('PERCENTILE_CONT(0.9) WITHIN GROUP (ORDER BY x)'), [6.8, 66, null, 3])
  assert.deepEqual(by('PERCENTILE_CONT(0.9) WITHIN GROUP (ORDER BY x DESC)'), [5.2, 1.9, null, 3])
})

test('mistakes that beginners make point at the right word, and offer a correction where there is one', () => {
  const cases: [string, RegExp, string, string | null][] = [
    ['SELCT name FROM customers', /Did you mean SELECT/, 'SELCT', 'SELECT'],
    ['SELECT name FORM customers', /Did you mean FROM/, 'FORM', 'FROM'],
    ["SELECT name FROM customers WEHRE city = 'Pune'", /Did you mean WHERE/, 'WEHRE', 'WHERE'],
    ['SELECT city, COUNT(*) FROM customers GRUOP BY city', /Did you mean GROUP/, 'GRUOP', 'GROUP'],
    ['SELECT name, FROM customers', /comma too many before FROM/, ',', ''],
    ['SELECT city COUNT(*) FROM customers', /comma or FROM before "COUNT"/, 'COUNT', null],
    ['SELECT name city id FROM customers', /comma or FROM before "id"/, 'id', null],
    ['SELECT name FROM customers WHERE city = "Delhi"', /put it in single quotes: 'Delhi'/, '"Delhi"', "'Delhi'"],
    ['SELECT nme FROM customers', /Did you mean name/, 'nme', 'name'],
    ['SELECT customers.name FROM customers c', /customers is called c here/, 'customers', 'c'],
    ['SELECT name FROM customers ORDER BY name WHERE id = 1', /WHERE is in the wrong place/, 'WHERE', null],
    ['SELECT amount * 2 AS double FROM orders WHERE double > 5', /worked out after this/, 'double > 5', null],
    ['SELECT orders.amount FROM customers', /Add it with JOIN orders/, 'orders', null],
    ['SELECT placed_on + 7 FROM orders', /INTERVAL 7 DAY/, '+', null],
    ["SELECT 'a' + 'b'", /To join text, use \|\|/, '+', null],
    ['SELECT COUNT(*) FROM orders)', /closes nothing/, ')', null],
    ['SELECT RANDOM()', /each plan would get a different answer/, 'RANDOM', null],
    ['SELECT id FROM orders WHERE id = ?', /Write the value itself/, '?', null],
  ]
  for (const [sql, message, at, fix] of cases) {
    assert.throws(() => analyze(sql, db), (e: unknown) => {
      assert.ok(e instanceof SqlError, `${sql} threw ${e}`)
      assert.match(e.message, message)
      assert.equal(e.pos, at === ')' ? sql.lastIndexOf(at) : at === '+' || at === ',' ? sql.indexOf(at) : sql.indexOf(at), sql)
      assert.equal(e.fix, fix, sql)
      return true
    })
  }
  const curly = query('SELECT COUNT(*) FROM customers WHERE city = ‘Pune’', db).rows
  assert.deepEqual(curly, query("SELECT COUNT(*) FROM customers WHERE city = 'Pune'", db).rows)
})

test('queries that work but surprise people come with a warning', () => {
  const warnings = (sql: string) => analyze(sql, db, { advise: false }).warnings.join('\n')
  assert.match(warnings('SELECT name FROM restaurants WHERE rating = NULL'), /IS NULL/)
  assert.match(warnings('SELECT SUM(amount) / COUNT(*) FROM orders'), /decimals are dropped/)
  assert.match(warnings('UPDATE orders SET amount = amount * 1.1'), /rounded/)
  assert.equal(warnings('SELECT SUM(amount) * 1.0 / COUNT(*) FROM orders WHERE rider_id IS NULL'), '')
})

test('a script is cut into statements, and the ones with nothing to do here are left out', () => {
  const script = "BEGIN;\nCREATE TABLE t (a TEXT); -- one; two\nINSERT INTO t VALUES ('x;y');;\nCOMMIT;\nSELECT * FROM t"
  const parts = splitStatements(script)
  assert.deepEqual(parts.map((p) => p.sql.split(' ')[0]), ['CREATE', 'INSERT', 'SELECT'])
  for (const p of parts) assert.ok(script.startsWith(p.sql, p.start))
  const mine = tiffin()
  for (const p of parts.slice(0, -1)) run(p.sql, mine)
  assert.deepEqual(query(parts.at(-1)!.sql, mine).rows, [['x;y']])
})
