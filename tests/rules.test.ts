import assert from 'node:assert/strict'
import { test } from 'node:test'
import { tiffin } from '../src/data/tiffin.ts'
import { SqlError, analyze, query, run } from '../src/engine/index.ts'

const school = `CREATE TABLE students (
  id INT PRIMARY KEY AUTO_INCREMENT,
  name VARCHAR(50) NOT NULL,
  grade CHAR(1) DEFAULT 'C' CHECK (grade IN ('A', 'B', 'C')),
  email TEXT UNIQUE,
  score DECIMAL(5, 2),
  joined DATE DEFAULT CURRENT_DATE,
  town INT REFERENCES towns (id) ON DELETE CASCADE
) ENGINE=InnoDB`

test('a table holds its rows to its keys and rules', () => {
  const db = tiffin()
  assert.equal(run(school, db), "Created students. It's empty.")
  assert.equal(run("INSERT INTO students (name, grade, email, score) VALUES ('Asha', 'A', 'a@x', 91.5), ('Ravi', DEFAULT, NULL, '72')", db), 'Added 2 rows to students.')
  assert.equal(run("INSERT INTO students (id, name) VALUES (10, 'Meena')", db), 'Added 1 row to students.')
  run("INSERT INTO students (name) VALUES ('Dev')", db)
  assert.deepEqual(query('SELECT id, name, grade, score FROM students', db).rows, [[1, 'Asha', 'A', 91.5], [2, 'Ravi', 'C', 72], [10, 'Meena', 'C', null], [11, 'Dev', 'C', null]])
  assert.deepEqual(db.indexes.filter((i) => i.table === 'students').map((i) => i.column), ['id', 'email'], 'keys get an index')

  const before = query('SELECT * FROM students', db).rows
  for (const [sql, why] of [
    ["INSERT INTO students (id, name) VALUES (1, 'Twin')", /two rows with id = 1, because it's the primary key/],
    ["INSERT INTO students (name, email) VALUES ('New', 'b@x'), ('Copy', 'b@x')", /two rows with email = 'b@x', because it has to be unique/],
    ["INSERT INTO students (name, grade) VALUES ('Bad', 'Z')", /breaks the rule CHECK \(grade IN \('A', 'B', 'C'\)\)/],
    ["INSERT INTO students (grade) VALUES ('A')", /students\.name can't be NULL/],
    ['UPDATE students SET id = 1', /id = 1/],
    ['UPDATE students SET id = NULL WHERE id = 2', /it's the primary key/],
    ["UPDATE students SET grade = 'F' WHERE id = 2", /CHECK/],
  ] as [string, RegExp][]) {
    assert.throws(() => run(sql, db), (e: unknown) => e instanceof SqlError && why.test(e.message), sql)
    assert.throws(() => analyze(sql, db), SqlError, 'looking at the plan says so too')
  }
  assert.deepEqual(query('SELECT * FROM students', db).rows, before, 'nothing changed')
  assert.equal(run('UPDATE students SET id = id + 1', db), 'Changed 4 rows in students.', 'values may pass through each other')
  assert.equal(run('UPDATE students SET email = NULL', db), 'Changed 4 rows in students.', 'NULL never repeats')
})

test('tables can be reshaped without losing rows, indexes or rules', () => {
  const db = tiffin()
  run(school, db)
  run("INSERT INTO students (name, grade) VALUES ('Asha', 'A'), ('Ravi', 'B')", db)
  assert.equal(run("ALTER TABLE students ADD COLUMN city TEXT DEFAULT 'Pune'", db), 'Added city to students.')
  assert.throws(() => run('ALTER TABLE students ADD phone TEXT NOT NULL', db), /without a DEFAULT/)
  run('ALTER TABLE students RENAME COLUMN grade TO level', db)
  run('CREATE INDEX by_score ON students (score)', db)
  run('ALTER TABLE students DROP COLUMN email', db)
  run('ALTER TABLE students RENAME TO pupils', db)
  assert.throws(() => run("UPDATE pupils SET level = 'F'", db), /CHECK \(level IN/)
  assert.deepEqual(query('SELECT name, level, city FROM pupils WHERE id = 2', db).rows, [['Ravi', 'B', 'Pune']])
  assert.deepEqual(db.indexes.filter((i) => i.table === 'pupils').map((i) => i.name), ['idx_pupils_id', 'idx_pupils_score'])
  assert.throws(() => run('CREATE UNIQUE INDEX u ON pupils (city)', db), /two rows have city = 'Pune'/)
  run('CREATE UNIQUE INDEX u ON pupils (name)', db)
  assert.throws(() => run("INSERT INTO pupils (name) VALUES ('Asha')", db), /has to be unique/)
  assert.throws(() => run('ALTER TABLE pupils ADD PRIMARY KEY (name)', db), /already has a primary key/)
  assert.equal(run('TRUNCATE TABLE pupils', db), 'Deleted 2 rows from pupils.')
})

test('views work like tables, and say so when they stop working', () => {
  const db = tiffin()
  assert.equal(run("CREATE VIEW regulars (who, orders) AS SELECT c.name, COUNT(*) FROM customers c JOIN orders o ON o.customer_id = c.id GROUP BY c.id HAVING COUNT(*) > 40", db), 'Created the view regulars. Use it like a table.')
  assert.deepEqual(query('SELECT who FROM regulars ORDER BY orders DESC, who LIMIT 3', db).rows, query('SELECT c.name FROM customers c JOIN orders o ON o.customer_id = c.id GROUP BY c.id, c.name HAVING COUNT(*) > 40 ORDER BY COUNT(*) DESC, c.name LIMIT 3', db).rows)
  const before = query('SELECT SUM(orders) FROM regulars', db).rows[0][0] as number
  run('DELETE FROM orders WHERE id % 2 = 0', db)
  assert.ok((query('SELECT COALESCE(SUM(orders), 0) FROM regulars', db).rows[0][0] as number) < before, 'it follows the tables behind it')
  assert.throws(() => run("INSERT INTO regulars VALUES ('x', 1)", db), /is a view, and only tables can be changed/)
  assert.throws(() => run('CREATE TABLE regulars (id INT)', db), /already a view called regulars/)
  assert.throws(() => run('CREATE VIEW regulars AS SELECT 1', db), /CREATE OR REPLACE VIEW/)
  run('DROP TABLE orders', db)
  assert.throws(() => query('SELECT * FROM regulars', db), /The view regulars doesn't work any more\. There's no table called orders/)
  assert.equal(run('DROP VIEW regulars', db), 'Dropped regulars.')
})

test('UPDATE and DELETE can read a second table, but not take two values for one row', () => {
  const fresh = () => tiffin()
  const total = (db: ReturnType<typeof tiffin>) => query('SELECT COUNT(*), SUM(amount) FROM orders', db).rows[0]
  const [a, b] = [fresh(), fresh()]
  run("UPDATE orders SET amount = amount + 1 FROM customers c WHERE c.id = orders.customer_id AND c.city = 'Pune'", a)
  run("UPDATE orders SET amount = amount + 1 WHERE customer_id IN (SELECT id FROM customers WHERE city = 'Pune')", b)
  assert.deepEqual(total(a), total(b))
  run("DELETE o FROM orders o JOIN customers c ON c.id = o.customer_id WHERE c.city = 'Delhi'", a)
  run("DELETE FROM orders WHERE customer_id IN (SELECT id FROM customers WHERE city = 'Delhi')", b)
  assert.deepEqual(total(a), total(b))
  assert.throws(() => run('UPDATE customers SET city = o.status FROM orders o WHERE o.customer_id = customers.id', a), /matched by several rows with different values/)
})

test('a table that would not fit is turned down before it is made', () => {
  const db = tiffin()
  assert.throws(() => run('CREATE TABLE huge AS SELECT a.id FROM orders a, orders b', db, 25_000_000), /The limit is 200,000/)
  assert.throws(() => run('CREATE TABLE huge AS SELECT a.id FROM orders a, orders b, orders c', db, 1_000_000), /stopped after 1,000,000 row operations, and nothing was changed/)
  assert.equal(db.tables.has('huge'), false)
  const { rows, total } = analyze('SELECT a.id FROM orders a, riders b', db, { keep: 100, advise: false })
  assert.deepEqual([rows.length, total], [100, 2400 * db.tables.get('riders')!.count])
})
