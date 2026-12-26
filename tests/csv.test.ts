import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CsvError, readCsv, splitCsv } from '../src/data/csv.ts'
import { Catalog, plainName, query } from '../src/engine/index.ts'

test('quotes, commas, line breaks and both kinds of line ending are read correctly', () => {
  assert.deepEqual(splitCsv('a,b\r\n"x, y","say ""hi"""\n"two\nlines",\n\n1,2'), [['a', 'b'], ['x, y', 'say "hi"'], ['two\nlines', ''], ['1', '2']])
  assert.deepEqual(splitCsv('\uFEFFa\n1'), [['a'], ['1']])
  assert.throws(() => splitCsv('a\n"open'), CsvError)
})

test('column types come from the values, and codes with leading zeros stay text', () => {
  const { columns, rows } = readCsv('Order ID,Unit price,PIN,Note,Empty,Unit price\n1,2.5,00123,hello,,3\n2,,56001,,,4')
  assert.deepEqual(columns.map((c) => `${c.name} ${c.type}`), ['order_id INTEGER', 'unit_price REAL', 'pin TEXT', 'note TEXT', 'empty TEXT', 'unit_price_2 INTEGER'])
  assert.deepEqual(rows, [[1, 2.5, '00123', 'hello', null, 3], [2, null, '56001', null, null, 4]])
})

test('files that make no sense are turned away with a reason', () => {
  assert.throws(() => readCsv(''), /empty/)
  assert.throws(() => readCsv('a,b'), /no rows/)
  assert.throws(() => readCsv('a,b\n1,2\n3'), /Row 2 has 1 fields, but there are 2 columns/)
})

test('a loaded file can be queried like any other table', () => {
  const db = new Catalog()
  const { columns, rows } = readCsv('city,people\nPune,5\nDelhi,9\nPune,1')
  db.addTable(plainName('My Cities (2)', 'data'), columns, rows)
  assert.deepEqual(query('SELECT city, SUM(people) FROM my_cities_2 GROUP BY city ORDER BY 2', db).rows, [['Pune', 6], ['Delhi', 9]])
  assert.equal(plainName('2026 sales', 'data'), '_2026_sales')
})
