import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { readCsv } from '../src/data/csv.ts'
import { lostViews, toCatalog } from '../src/data/database.ts'
import type { Database } from '../src/data/database.ts'
import { openFiles } from '../src/data/open.ts'
import { readScript } from '../src/data/script.ts'
import { query } from '../src/engine/index.ts'

const bytes = (text: string) => new Uint8Array(Buffer.from(text))
const shape = (db: Database) => db.tables.map((t) => `${t.name}(${t.columns.map((c) => `${c.name} ${c.type}`).join(', ')}) ${t.rows.length}`)
const script = (text: string) => readScript(text).finish('x')

/** A zip file, written out the way every program does it. */
function zip(files: Record<string, string>): Uint8Array {
  const parts: Buffer[] = []
  const list: Buffer[] = []
  let at = 0
  for (const [name, text] of Object.entries(files)) {
    const [data, label] = [deflateRawSync(text), Buffer.from(name)]
    const sizes = Buffer.alloc(12)
    sizes.writeUInt32LE(data.length, 4)
    sizes.writeUInt32LE(Buffer.byteLength(text), 8)
    const head = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4, 20, 0, 0, 0, 8, 0, 0, 0, 0, 0]), sizes, Buffer.from([label.length, 0, 0, 0]), label, data])
    const entry = Buffer.concat([Buffer.from([0x50, 0x4b, 1, 2, 20, 0, 20, 0, 0, 0, 8, 0, 0, 0, 0, 0]), sizes, Buffer.from([label.length, 0]), Buffer.alloc(16), label])
    entry.writeUInt32LE(at, 42)
    list.push(entry)
    parts.push(head)
    at += head.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(list.length, 10)
  end.writeUInt32LE(at, 16)
  return new Uint8Array(Buffer.concat([...parts, ...list, end]))
}

test('untidy CSV values become numbers and dates, and the reader is told', () => {
  const { columns, rows, notes } = readCsv(
    'amount,share,day,short,named,score,paid,code,both ways\n"₹1,23,456.50",19%,18/03/2025,3/14/25,5 Mar 2025,NA,TRUE,007,03/04/2025\n"(1,200)",7%,01/12/2025,12/1/25,"17 Nov 2024 3:07 PM",15,false,010,05/06/2025\n,,,,,,,,',
  )
  assert.deepEqual(columns.map((c) => c.type), ['REAL', 'INTEGER', 'TEXT', 'TEXT', 'TEXT', 'INTEGER', 'INTEGER', 'TEXT', 'TEXT'])
  assert.deepEqual(rows, [
    [123456.5, 19, '2025-03-18', '2025-03-14', '2025-03-05', null, 1, '007', '03/04/2025'],
    [-1200, 7, '2025-12-01', '2025-12-01', '2024-11-17 15:07:00', 15, 0, '010', '05/06/2025'],
    [null, null, null, null, null, null, null, null, null],
  ])
  assert.match(notes.join('\n'), /count as numbers: amount, score[^]*19% is 19: share[^]*rewritten as year-month-day[^]*: day, short, named[^]*true is 1[^]*: paid[^]*left as text: both_ways/)
  assert.deepEqual(readCsv('a;b\n1;1.234,50\n2;0,5').rows, [[1, 1234.5], [2, 0.5]], 'commas for decimals, where semicolons are between the values')
  assert.deepEqual(readCsv('phone,date\n+919876543210,2025-01-31\n+919876543211,2025-02-01').columns.map((c) => c.type), ['TEXT', 'TEXT'])
  assert.deepEqual(readCsv('d\n31/04/2025\n30/04/2025').rows[0], ['31/04/2025'], 'April has 30 days, so this column stays as it is')
})

test('uneven lines, titles and missing column names are dealt with, and the reader is told', () => {
  const read = (text: string) => {
    const { columns, rows, notes } = readCsv(text)
    return [columns.map((c) => c.name).join(), rows, notes.length] as const
  }
  assert.deepEqual(read('id,name,city\n1,a,x\n2,b\n3,c,z'), ['id,name,city', [[1, 'a', 'x'], [2, 'b', null], [3, 'c', 'z']], 1])
  assert.deepEqual(read('id,name,\n1,a,\n2,b,'), ['id,name', [[1, 'a'], [2, 'b']], 0])
  assert.deepEqual(read('id,name\n1,a,\n2,b,'), ['id,name', [[1, 'a'], [2, 'b']], 0])
  assert.deepEqual(read('Sales 2026\n\nid,name,n\n1,a,20\n2,b,30'), ['id,name,n', [[1, 'a', 20], [2, 'b', 30]], 1])
  assert.deepEqual(read('1,Asha,200\n2,Bela,300'), ['column1,column2,column3', [[1, 'Asha', 200], [2, 'Bela', 300]], 1])
  assert.deepEqual(read('country,2024,2025\nIndia,1,2\nJapan,3,4'), ['country,_2024,_2025', [['India', 1, 2], ['Japan', 3, 4]], 0], 'years across the top are names')
  assert.deepEqual(read('id,name\n1,a\n2,b,c\n3,d\n4,e'), ['id,name', [[1, 'a'], [2, 'b'], [3, 'd'], [4, 'e']], 1])
})

test('Excel workbooks open with every sheet as a table', async () => {
  const cell = (ref: string, v: string | number, more = '') => `<c r="${ref}"${more}><v>${v}</v></c>`
  const db = await openFiles([{
    name: 'shop.xlsx',
    bytes: zip({
      'xl/workbook.xml': '<workbook><sheets><sheet name="Sales &amp; returns" sheetId="1" r:id="rId1"/><sheet name="People" sheetId="2" r:id="rId2"/><sheet name="Empty" sheetId="3" r:id="rId3"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/><Relationship Id="rId3" Target="worksheets/sheet3.xml"/></Relationships>',
      'xl/sharedStrings.xml': '<sst><si><t>Quarterly report</t></si><si><t>id</t></si><si><r><t>Sold </t></r><r><t>on</t></r></si><si><t>price</t></si><si><t>Asha &lt;3</t></si></sst>',
      'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="dd\\-mmm\\-yy hh:mm"/><numFmt numFmtId="165" formatCode="&quot;days&quot;0"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>',
      'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="1">${cell('A1', 0, ' t="s"')}</row><row r="3">${cell('A3', 1, ' t="s"')}${cell('B3', 2, ' t="s"')}${cell('D3', 3, ' t="s"')}</row>
        <row r="4">${cell('A4', 1)}${cell('B4', 46023, ' s="1"')}<c r="C4" s="1"/>${cell('D4', 2.5, ' s="3"')}</row><row r="5">${cell('A5', 2)}${cell('B5', 46023.75, ' s="2"')}${cell('D5', '#N/A', ' t="e"')}</row></sheetData></worksheet>`,
      'xl/worksheets/sheet2.xml': `<x:worksheet xmlns:x="m"><x:sheetData><x:row><x:c t="inlineStr"><x:is><x:t>name</x:t></x:is></x:c><x:c t="inlineStr"><x:is><x:t>member</x:t></x:is></x:c></x:row><x:row><x:c t="s"><x:v>4</x:v></x:c><x:c t="b"><x:v>1</x:v></x:c></x:row></x:sheetData></x:worksheet>`,
      'xl/worksheets/sheet3.xml': '<worksheet><sheetData/></worksheet>',
    }),
  }])
  assert.deepEqual(shape(db), ['sales_returns(id INTEGER, sold_on TEXT, price REAL) 2', 'people(name TEXT, member INTEGER) 1'])
  assert.deepEqual(db.tables.map((t) => t.rows), [[[1, '2026-01-01', 2.5], [2, '2026-01-01 18:00:00', null]], [['Asha <3', 1]]])
})

test('zip files and JSON open too', async () => {
  const both = await openFiles([{ name: 'archive.zip', bytes: zip({ 'data/users.csv': 'id,name\n1,Asha', 'data/README.txt': 'Hello', '__MACOSX/data/._users.csv': 'x', 'data/visits.csv': 'user_id,n\n1,5' }) }])
  assert.deepEqual([both.title, shape(both)], ['archive.zip', ['users(id INTEGER, name TEXT) 1', 'visits(user_id INTEGER, n INTEGER) 1']])
  await assert.rejects(openFiles([{ name: 'photos.zip', bytes: zip({ 'a.png': 'x' }) }]), /nothing in photos\.zip that this page can read/)
  const list = await openFiles([{ name: 'people.json', bytes: bytes('[{"id": 1, "name": "Asha", "vip": true, "tags": ["a"]}, {"id": 2, "age": 30.5}]') }])
  assert.deepEqual(list.tables, [{ name: 'people', columns: [{ name: 'id', type: 'INTEGER' }, { name: 'name', type: 'TEXT' }, { name: 'vip', type: 'INTEGER' }, { name: 'tags', type: 'TEXT' }, { name: 'age', type: 'REAL' }], rows: [[1, 'Asha', 1, '["a"]', null], [2, null, null, null, 30.5]] }])
  assert.deepEqual(shape(await openFiles([{ name: 'db.json', bytes: bytes('{"users": [{"id": 1}], "posts": [{"id": 5}, {"id": 6}]}') }])), ['users(id INTEGER) 1', 'posts(id INTEGER) 2'])
  assert.deepEqual(shape(await openFiles([{ name: 'log.jsonl', bytes: bytes('{"a": 1}\n{"a": 2}\n') }])), ['log(a INTEGER) 2'])
})

test('changes further down a SQL file are carried out in order', () => {
  const db = script(`
    CREATE TABLE stock (id INTEGER PRIMARY KEY, item TEXT, qty INTEGER);
    INSERT INTO stock VALUES (1, 'pen', 10), (2, 'book', 2 * 10), (3, 'bag', 30);
    UPDATE stock SET qty = 0 WHERE id = 1;
    DELETE FROM stock WHERE item = 'bag';
    ALTER TABLE stock ADD COLUMN price REAL;
    INSERT INTO stock VALUES (4, 'cup', 5, 2.5);
    INSERT INTO stock (id, item) SELECT id + 10, item FROM stock WHERE qty > 1;
    CREATE TABLE names AS SELECT id, item FROM stock;
    INSERT INTO names VALUES (99, 'late');
    MERGE INTO stock USING names ON (1 = 1);
    UPDATE stock SET nothing = 1;`)
  assert.deepEqual(db.tables.map((t) => [t.name, t.rows]), [
    ['stock', [[1, 'pen', 0, null], [2, 'book', 20, null], [4, 'cup', 5, 2.5], [12, 'book', null, null], [14, 'cup', null, null]]],
    ['names', [[1, 'pen'], [2, 'book'], [4, 'cup'], [12, 'book'], [14, 'cup'], [99, 'late']]],
  ])
  assert.match(db.notes.join('\n'), /1 statement that changes the data was left out/)
})

test('SQL Server scripts keep their rows when SET has nothing after it', () => {
  const insert = (id: number) => `INSERT [dbo].[Orders] ([OrderID], [Placed]) VALUES (${id}, CAST(N'2025-01-02T00:00:00.000' AS DateTime))`
  const db = script(`SET ANSI_NULLS ON\nGO\nCREATE TABLE [dbo].[Orders]([OrderID] [int] IDENTITY(1,1) NOT NULL, [Placed] [datetime])\nGO\nSET IDENTITY_INSERT [dbo].[Orders] ON\n${insert(1)}\n${insert(2)}\nSET IDENTITY_INSERT [dbo].[Orders] OFF\nGO\n`)
  assert.deepEqual(shape(db), ['orders(orderid INTEGER, placed TEXT) 2'])
})

test('values that a file works out are worked out here', () => {
  const db = script("CREATE TABLE emp (n NUMBER(4), hired DATE); INSERT INTO emp VALUES (1 + 1, TO_DATE('17-11-1981', 'dd-mm-yyyy')); INSERT INTO emp VALUES (3, DATE '1981-06-09'); INSERT INTO emp VALUES (4, nextval('x'));")
  assert.deepEqual(db.tables[0].rows, [[2, '1981-11-17'], [3, '1981-06-09'], [4, null]])
  assert.match(db.notes.join(), /1 value is NULL here/)
  assert.match(script('CREATE TABLE a (b int);').notes.join(), /has no rows, only the tables/)
})

test('views in a file work, whichever database wrote them', async () => {
  for (const name of ['postgres.sql', 'mysql.sql', 'sqlite.sql']) {
    const db = await openFiles([{ name, bytes: new Uint8Array(readFileSync(new URL(`files/${name}`, import.meta.url))) }])
    const catalog = toCatalog(db)
    assert.deepEqual(lostViews(db, catalog), [], name)
    assert.ok(query('SELECT * FROM v', catalog).rows.length > 0, name)
  }
  const db = script('CREATE VIEW b AS SELECT * FROM a; CREATE VIEW a AS SELECT n FROM t WHERE n > 1; CREATE VIEW odd AS SELECT pivot_it(n) FROM t; CREATE TABLE t (n int); INSERT INTO t VALUES (1), (2);')
  const catalog = toCatalog(db)
  assert.deepEqual(query('SELECT * FROM b', catalog).rows, [[2]], 'a view can use one that comes later')
  assert.match(lostViews(db, catalog)[0], /1 view was left out[^]*odd/)
})
