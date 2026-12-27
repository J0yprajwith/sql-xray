import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { BANK_QUESTIONS, bank } from '../src/data/bank.ts'
import { random, tiffin } from '../src/data/tiffin.ts'
import { MAX_ROWS, OpenError, toCatalog } from '../src/data/database.ts'
import type { Database } from '../src/data/database.ts'
import { openFiles } from '../src/data/open.ts'
import { findLinks, writeQuestions } from '../src/data/questions.ts'
import { readScript } from '../src/data/script.ts'
import { readSqlite } from '../src/data/sqlite.ts'
import { analyze, query } from '../src/engine/index.ts'
import type { Catalog } from '../src/engine/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'open-'))
after(() => rmSync(dir, { recursive: true, force: true }))
let files = 0

/** Lets real SQLite make a file, reads it with the reader here, and checks that every row of every table is the same. */
function roundTrip(setup: string, fill?: (db: DatabaseSync) => void) {
  const path = join(dir, `${++files}.db`)
  const db = new DatabaseSync(path)
  db.exec(setup)
  fill?.(db)
  const read = readSqlite(new Uint8Array(readFileSync(path)))
  for (const table of read.tables) {
    const quoted = `"${table.name.replaceAll('"', '""')}"`
    const statement = db.prepare(`SELECT * FROM ${quoted}`)
    statement.setReadBigInts(true)
    const expected = (statement.all() as Record<string, unknown>[]).map((row) =>
      Object.values(row).map((v) => (typeof v === 'bigint' ? (Number.isSafeInteger(Number(v)) ? Number(v) : String(v)) : v instanceof Uint8Array ? `(${v.length.toLocaleString('en-US')} byte${v.length === 1 ? '' : 's'})` : v)),
    )
    assert.equal(table.total, expected.length, table.name)
    assert.deepEqual(table.rows, expected, table.name)
  }
  db.close()
  return read
}

test('a SQLite file with thousands of rows, long text and every kind of value reads back exactly', () => {
  for (const [pageSize, encoding] of [[512, 'UTF-8'], [4096, 'UTF-16le'], [1024, 'UTF-16be'], [65536, 'UTF-8']]) {
    const read = roundTrip(`PRAGMA page_size=${pageSize}; PRAGMA encoding='${encoding}'; CREATE TABLE things (id INTEGER PRIMARY KEY, n INT, r REAL, t TEXT, b BLOB, x)`, (db) => {
      const next = random(pageSize as number)
      const insert = db.prepare('INSERT INTO things VALUES (?, ?, ?, ?, ?, ?)')
      db.exec('BEGIN')
      for (let i = 0; i < 3000; i++) {
        const big = [0n, 1n, -1n, 127n, -129n, 40_000n, -8_388_609n, 5_000_000_000n, 2n ** 47n, 2n ** 60n, -(2n ** 63n)][Math.floor(next() * 11)]
        insert.run(i % 500 === 9 ? 2n ** 60n + BigInt(i) : i * 3 - 50, big, next() < 0.1 ? null : (next() - 0.5) * 1e6, 'naïve ₹ 日本 😀 '.repeat(Math.floor(next() ** 8 * 900)), new Uint8Array(Math.floor(next() ** 6 * 9000)), next() < 0.5 ? 'text' : 7)
      }
      db.exec('COMMIT; DELETE FROM things WHERE id % 7 = 0')
    })
    assert.equal(read.tables.length, 1)
  }
})

test('a SQLite file keeps its keys, links, defaults and unusual tables', () => {
  const read = roundTrip(
    `CREATE TABLE "Order Details" ("Order ID" INTEGER, [Unit Price] NUMERIC(10,2) NOT NULL DEFAULT 0, \`group\` TEXT, PRIMARY KEY ("Order ID", "group"));
     CREATE TABLE city (code TEXT PRIMARY KEY, name TEXT, people INT) WITHOUT ROWID;
     CREATE TABLE visits (who TEXT, day DATE, code TEXT REFERENCES city, PRIMARY KEY (day, who)) WITHOUT ROWID;
     CREATE TABLE people (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, city TEXT, FOREIGN KEY (city) REFERENCES city (code));
     CREATE INDEX by_name ON people (name COLLATE NOCASE, city DESC);
     INSERT INTO city VALUES ('PNQ', 'Pune', 3), ('DEL', 'Delhi', 20), ('BLR', 'Bengaluru', 12);
     INSERT INTO people (name) VALUES ('a'), ('b');
     ALTER TABLE people ADD COLUMN status TEXT DEFAULT 'it''s new';
     ALTER TABLE people ADD COLUMN score REAL DEFAULT -1.5;
     INSERT INTO people (name, city, status, score) VALUES ('c', 'PNQ', NULL, 3);
     INSERT INTO "Order Details" VALUES (1, 9.5, 'x'), (1, 12, 'y'), (2, 7, 'x');
     INSERT INTO visits VALUES ('z', '2026-01-02', 'PNQ'), ('a', '2026-01-02', 'DEL'), ('m', '2025-12-31', 'BLR');
     CREATE VIEW rich AS SELECT * FROM people;
     CREATE TRIGGER t AFTER INSERT ON city BEGIN UPDATE city SET people = 0; END;
     CREATE VIRTUAL TABLE search USING fts5(body);
     CREATE TABLE empty_one (a, b)`,
  )
  const db = read.finish('shop')
  assert.deepEqual(db.tables.map((t) => `${t.name} ${t.columns.map((c) => `${c.name}:${c.type}`).join(' ')} ${t.rows.length}`), [
    'order_details order_id:INTEGER unit_price:REAL group:TEXT 3',
    'city code:TEXT name:TEXT people:INTEGER 3',
    'visits who:TEXT day:TEXT code:TEXT 3',
    'people id:INTEGER name:TEXT city:TEXT status:TEXT score:REAL 3',
    'empty_one a:TEXT b:TEXT 0',
  ])
  assert.deepEqual(db.indexes.map((i) => `${i.table}.${i.column}`).sort(), ['city.code', 'order_details.order_id', 'people.id', 'people.name', 'visits.day'])
  assert.deepEqual(db.links, [
    { table: 'visits', column: 'code', toTable: 'city', toColumn: 'code' },
    { table: 'people', column: 'city', toTable: 'city', toColumn: 'code' },
  ])
  assert.match(db.notes.join('\n'), /Order Details is order_details[^]*1 table was left out[^]*3 indexes cover more than one column/)

  // Names from before the file was opened still work, however they're quoted.
  const catalog = toCatalog(db)
  for (const sql of [
    'SELECT "Order ID", SUM("Unit Price") AS "Total price" FROM "Order Details" GROUP BY "Order ID" ORDER BY "Total price" DESC',
    'SELECT `Order Details`.`Order ID`, SUM(`Unit Price`) FROM `Order Details` GROUP BY `Order ID` ORDER BY 2 DESC',
    'SELECT d.[Order ID], SUM(d.[Unit Price]) FROM [Order Details] d GROUP BY 1 ORDER BY 2 DESC'.replace('GROUP BY 1', 'GROUP BY d.[Order ID]'),
    'SELECT order_id, SUM(unit_price) FROM order_details WHERE "group" <> \'z\' GROUP BY order_id ORDER BY 2 DESC',
  ]) assert.deepEqual(query(sql, catalog).rows, [[1, 21.5], [2, 7]], sql)
  assert.throws(() => query('SELECT group FROM order_details', catalog), /put it in double quotes: "group"/)
})

test('random SQLite files read back exactly', () => {
  const next = random(11)
  const int = (n: number) => Math.floor(next() * n)
  for (let f = 0; f < 60; f++) {
    const width = 1 + int(6)
    const types = Array.from({ length: width }, () => ['INTEGER', 'TEXT', 'REAL', 'NUMERIC', '', 'VARCHAR(20)', 'BLOB'][int(7)])
    const keyed = next() < 0.3
    const columns = types.map((t, i) => `"c ${i}" ${t}`).join(', ')
    roundTrip(`PRAGMA page_size=${512 << int(5)}; CREATE TABLE t (k ${keyed ? 'TEXT' : 'INTEGER'} PRIMARY KEY, ${columns}) ${keyed ? 'WITHOUT ROWID' : ''}`, (db) => {
      const insert = db.prepare(`INSERT INTO t VALUES (?${', ?'.repeat(width)})`)
      db.exec('BEGIN')
      for (let i = int(900); i > 0; i--) {
        insert.run(keyed ? `${i}`.padStart(int(30), 'k') + i : i * 5, ...types.map(() => [null, int(1e9), next() * 1e-5, 'é'.repeat(int(5)), 'x'.repeat(int(3000)), new Uint8Array(int(50))][int(6)]))
      }
      db.exec(`COMMIT; DELETE FROM t WHERE rowid % 3 = 0`.replace('rowid % 3 = 0', keyed ? "k LIKE '%3'" : 'k % 3 = 0'))
    })
  }
})

test('a damaged or cut-off SQLite file is turned away with a reason, and never hangs', () => {
  const path = join(dir, 'whole.db')
  const db = new DatabaseSync(path)
  db.exec("CREATE TABLE t (a, b); WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 5000) INSERT INTO t SELECT i, 'row ' || i FROM n")
  db.close()
  const whole = new Uint8Array(readFileSync(path))
  assert.throws(() => readSqlite(whole.slice(0, whole.length / 2)), OpenError)
  const next = random(3)
  for (let i = 0; i < 400; i++) {
    const bent = whole.slice()
    for (let n = 0; n < 5; n++) bent[100 + Math.floor(next() * (next() < 0.5 ? 400 : bent.length - 100))] = Math.floor(next() * 256)
    try {
      readSqlite(bent).finish('x')
    } catch (error) {
      assert.ok(error instanceof OpenError, `${(error as Error).stack}`)
    }
  }
})

/** Files made by pg_dump 16, mysqldump (MariaDB 10.11) and sqlite3, from small databases full of awkward names and values. */
const exported = (name: string) => readFileSync(join(import.meta.dirname, 'files', name), 'utf8')
const shape = (db: Database) => db.tables.map((t) => `${t.name}(${t.columns.map((c) => `${c.name} ${c.type}`).join(', ')}) ${t.rows.length}`)
const uploaded = (name: string, body: string | Uint8Array) => ({ name, bytes: typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body) })

test('a pg_dump export opens with its tables, values, keys and links', () => {
  const db = readScript(exported('postgres.sql')).finish('shop')
  assert.deepEqual(shape(db), [
    'customers(id INTEGER, full_name TEXT, email TEXT, active INTEGER, joined TEXT, tags TEXT, mood TEXT, big TEXT, doc TEXT) 3',
    'lines(order_id INTEGER, line INTEGER, sku TEXT, qty INTEGER, price REAL) 90',
    'order(id INTEGER, customer_id INTEGER, total REAL, placed TEXT, note TEXT, pic TEXT) 40',
  ])
  const [customers, , orders] = db.tables
  assert.deepEqual(customers.rows[1].slice(0, 5), [2, 'Tab\there\nnew line \\ slash', null, 0, null])
  assert.deepEqual([customers.rows[2][1], customers.rows[2][2], customers.rows[0][7]], ['नीला ₹ 😀', '\\N', '9007199254740993'])
  assert.deepEqual(orders.rows[4], [5, 3, 36.75, '2026-01-06', '', '(3 bytes)'])
  assert.deepEqual(orders.rows[1][4], 'say "hi"; -- not a comment')
  assert.deepEqual(db.links.map((l) => `${l.table}.${l.column} ${l.toTable}.${l.toColumn}`), ['lines.order_id order.id', 'order.customer_id customers.id'])
  assert.deepEqual(db.indexes.map((i) => `${i.table}.${i.column}`).sort(), ['customers.email', 'customers.id', 'lines.order_id', 'lines.sku', 'order.id', 'order.placed'])
  assert.match(db.notes.join('\n'), /Full Name|order\.vat was left out/)
})

test('a mysqldump export opens, with triggers and functions stepped over', () => {
  const db = readScript(exported('mysql.sql')).finish('shop')
  assert.deepEqual(shape(db), [
    'customers(id INTEGER, full_name TEXT, email TEXT, active INTEGER, joined TEXT, mood TEXT, big TEXT, flag INTEGER, doc TEXT) 3',
    'lines(order_id INTEGER, line INTEGER, sku TEXT, qty INTEGER, price REAL, key TEXT) 90',
    'order(id INTEGER, customer_id INTEGER, total REAL, placed TEXT, note TEXT, pic TEXT, vat REAL) 40',
  ])
  assert.deepEqual(db.tables[0].rows[1].slice(1, 8), ['Tab\there\nnew line \\ slash', null, 0, null, 'so, so', '5', 0])
  assert.deepEqual(db.tables[2].rows[4], [5, 3, 36.75, '2026-01-06', '', '(3 bytes)', 6.62])
  assert.equal(db.links.length, 2)
})

test('a sqlite3 .dump gives the same database as running it in SQLite', () => {
  const text = exported('sqlite.sql')
  const lite = new DatabaseSync(':memory:')
  lite.exec(text)
  const read = readScript(text)
  assert.deepEqual(read.tables.map((t) => t.name), ['people', 'cities', 'log'])
  for (const t of read.tables) {
    const columns = t.columns.filter((c) => !c.derived).map((c) => `"${c.name}"`).join(', ')
    const expected = (lite.prepare(`SELECT ${columns} FROM ${t.name}`).all() as Record<string, unknown>[]).map((r) => Object.values(r).map((v) => (v instanceof Uint8Array ? `\\x${Buffer.from(v).toString('hex')}` : v)))
    assert.deepEqual(t.rows.map((r) => r.filter((_, i) => !t.columns[i].derived)), expected, t.name)
  }
  assert.match(read.finish('x').notes.join('\n'), /people\.twice was left out/)
})

test('other ways of writing SQL are understood', () => {
  const server = readScript(`USE [Shop]\nGO\nSET ANSI_NULLS ON\nGO\nCREATE TABLE [dbo].[Order Items](\n\t[ItemID] [int] IDENTITY(1,1) NOT NULL,\n\t[Name] [nvarchar](50) NULL,\n\t[Price] [decimal](10, 2) NULL,\n\t[Added] [datetime] NULL,\n CONSTRAINT [PK_Items] PRIMARY KEY CLUSTERED ([ItemID] ASC) WITH (PAD_INDEX = OFF) ON [PRIMARY]\n) ON [PRIMARY]\nGO\nINSERT [dbo].[Order Items] ([ItemID], [Name], [Price], [Added]) VALUES (1, N\'Go; it\'\'s\', CAST(9.50 AS Decimal(10, 2)), CAST(N\'2026-01-02T00:00:00.000\' AS DateTime))\nINSERT [dbo].[Order Items] ([ItemID], [Name], [Price], [Added]) VALUES (2, NULL, NULL, NULL)\nGO\nALTER TABLE [dbo].[Order Items] ADD  DEFAULT ((0)) FOR [Price]\nGO\n`).finish('x')
  assert.deepEqual(shape(server), ['order_items(itemid INTEGER, name TEXT, price REAL, added TEXT) 2'])
  assert.deepEqual(server.tables[0].rows[0], [1, "Go; it's", 9.5, '2026-01-02T00:00:00.000'])
  assert.deepEqual(server.indexes, [{ table: 'order_items', column: 'itemid' }])

  const mixed = readScript(`-- MySQL dump 10.13  Distrib 8.0.36
    CREATE TABLE \`t\` (\`id\` int unsigned NOT NULL AUTO_INCREMENT, \`b\` bit(1) DEFAULT b'0', \`raw\` varbinary(9), \`s\` varchar(9) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT 'x,)', \`g\` point /*!80003 SRID 4326 */, PRIMARY KEY (\`id\`)) ENGINE=InnoDB;
    INSERT INTO \`t\` VALUES (1,_binary '\\0',_binary 'a\\0b','it\\'s',NULL),(2,_binary '',0xFF00,_utf8mb4 'q',ST_GeomFromText('POINT(1 2)')) ON DUPLICATE KEY UPDATE s = 'z;';
    REPLACE INTO t (s, id) VALUES ('later', 3);
    INSERT INTO t SELECT * FROM elsewhere;`).finish('x')
  assert.deepEqual(mixed.tables[0].rows, [[1, 0, '(3 bytes)', "it's", null], [2, 1, '(2 bytes)', 'q', null], [3, null, null, 'later', null]])
  assert.match(mixed.notes.join('\n'), /1 INSERT was left out[^]*1 value is NULL here/)

  const bare = readScript("insert into Cities (Name, People) values ('Pune', 3), ('Goa', null); insert into cities (name, people) values ('Delhi', 20);").finish('x')
  assert.deepEqual([shape(bare), bare.labels], [['cities(name TEXT, people INTEGER) 3'], { cities: 'Cities', name: 'Name', people: 'People' }])
})

test('files are recognised by what is in them, and the ones that cannot be read say what to do', async () => {
  const people = uploaded('people.csv', 'id;name\n1;Asha\n2;Ravi')
  const marks = uploaded('My Marks.csv', 'people_id,marks\n1,40\n2,55\n1,60')
  const db = await openFiles([people, marks])
  assert.deepEqual([db.title, shape(db)], ['2 CSV files', ['people(id INTEGER, name TEXT) 2', 'my_marks(people_id INTEGER, marks INTEGER) 3']])
  assert.deepEqual(findLinks(toCatalog(db), db.links).map((l) => `${l.table}.${l.column}`), ['my_marks.people_id'])
  assert.equal((await openFiles([uploaded('backup.sql.gz', gzipSync(exported('postgres.sql')))])).tables.length, 3)
  const utf16 = new Uint8Array(Buffer.from('\ufeffCREATE TABLE a (b int); INSERT INTO a VALUES (7);', 'utf16le'))
  assert.deepEqual((await openFiles([uploaded('powershell.sql', utf16)])).tables[0].rows, [[7]])
  assert.equal((await openFiles([uploaded('tabs.txt', 'a\tb\n1\t2')])).tables[0].columns.length, 2)

  const big = await openFiles([uploaded('big.csv', `n\n${Array.from({ length: MAX_ROWS + 5 }, (_, i) => i).join('\n')}`)])
  assert.equal(big.tables[0].rows.length, MAX_ROWS)
  assert.match(big.notes[0], /50,000 of 50,005 rows/)

  const refuses = async (name: string, body: string | Uint8Array, why: RegExp) => assert.rejects(openFiles([uploaded(name, body)]), (e: Error) => e instanceof OpenError && why.test(e.message))
  await refuses('a.dump', 'PGDMP\x01\x0e', /pg_dump --format=plain/)
  await refuses('a.xlsx', 'PK\x03\x04', /damaged/)
  await refuses('a.xls', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]), /before 2007/)
  await refuses('a.json', '{"a":', /valid JSON/)
  await refuses('a.json', '[1, 2]', /no list of objects/)
  await refuses('a.sql', 'CREATE VIEW v AS SELECT 1;', /views but no tables/)
  await refuses('a.bak', 'TAPE', /Generate Scripts/)
  await refuses('a.sql', 'SELECT 1;', /no tables in this file/)
  await refuses('a.sql', "CREATE TABLE t (a text); INSERT INTO t VALUES ('cut", /cut short/)
  await refuses('a.sql', 'CREATE TABLE t (a int);\nCOPY t (a) FROM stdin;\n1\n2', /cut short/)
  await refuses('a.jpg', new Uint8Array([255, 216, 255, 0, 1]), /isn't a kind of file/)
  await refuses('a.csv', '', /empty/)
  await assert.rejects(openFiles([people, uploaded('x.sql', 'CREATE TABLE t (a int)')]), /one database at a time/)
})

test('questions written for a database run, have an answer, and agree with SQLite', () => {
  const check = (name: string, catalog: Catalog, questions: { title: string; sql: string }[]) => {
    const lite = new DatabaseSync(':memory:')
    for (const t of catalog.tables.values()) {
      lite.exec(`CREATE TABLE "${t.name}" (${t.columns.map((c) => `"${c.name}" ${c.type}`).join(', ')}); BEGIN`)
      const insert = lite.prepare(`INSERT INTO "${t.name}" VALUES (${t.columns.map(() => '?').join(', ')})`)
      for (const row of t.rows) if (row) insert.run(...row)
      lite.exec('COMMIT')
    }
    for (const { title, sql } of questions) {
      const a = analyze(sql, catalog, { advise: false, budget: 5_000_000 })
      if (a.kind !== 'query') continue
      assert.ok(a.rows.length > 0, `${name}: ${title}`)
      // LIMIT may cut a tie anywhere, so compare the columns the query sorts by, and everything when nothing is cut.
      const expected = (lite.prepare(sql).all() as Record<string, unknown>[]).map((r) => Object.values(r))
      const plain = (rows: readonly unknown[][]) => rows.map((r) => JSON.stringify(r)).sort()
      if (/LIMIT/.test(sql)) assert.equal(a.rows.length, expected.length, `${name}: ${title}`)
      else assert.deepEqual(plain(a.rows as unknown[][]), plain(expected), `${name}: ${title}`)
      const best = /ORDER BY (?:\w+\.)?"?(\w+)"? DESC\nLIMIT/.exec(sql)?.[1]?.toLowerCase()
      const at = best ? a.columns.findIndex((c) => c.name.toLowerCase() === best) : -1
      if (at >= 0) assert.deepEqual(a.rows.map((r) => r[at]), expected.map((r) => r[at]), `${name}: ${title}`)
    }
  }
  const food = tiffin()
  const written = writeQuestions(food, findLinks(food, []))
  assert.deepEqual(findLinks(food, []).map((l) => `${l.table}.${l.column} ${l.toTable}`), ['orders.customer_id customers', 'orders.restaurant_id restaurants', 'orders.rider_id riders', 'order_items.order_id orders'])
  assert.ok(written.length >= 10)
  assert.ok(written.some((q) => q.title === 'Which customers have no orders?'))
  check('food', food, written)
  for (const file of ['postgres.sql', 'mysql.sql', 'sqlite.sql']) {
    const db = readScript(exported(file)).finish(file)
    const catalog = toCatalog(db)
    const questions = writeQuestions(catalog, findLinks(catalog, db.links), db.labels)
    assert.ok(questions.length >= 3, `${file}: ${questions.length}`)
    check(file, catalog, questions)
  }
  const money = toCatalog(bank())
  assert.deepEqual(bank(), bank())
  check('bank', money, BANK_QUESTIONS)
  check('bank', money, writeQuestions(money, bank().links))
})
