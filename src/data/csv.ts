import type { Row, StoredType } from '../engine/ast.ts'
import type { Column } from '../engine/catalog.ts'

export class CsvError extends Error {}

/** More than this and a plan that compares every pair would never finish. */
export const MAX_ROWS = 50_000

/** Split CSV text into fields, following RFC 4180: quotes can hold commas, line breaks and doubled quotes. */
export function splitCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let start = true
  const endField = () => (row.push(field), (field = ''), (start = true))
  const endRow = () => {
    endField()
    if (row.length > 1 || row[0] !== '') rows.push(row) // skip blank lines
    row = []
  }
  if (text.startsWith('\uFEFF')) text = text.slice(1)
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c !== '"') field += c
      else if (text[i + 1] === '"') field += text[++i]
      else quoted = false
    } else if (c === '"' && start) {
      quoted = true
      start = false
    } else if (c === ',') endField()
    else if (c === '\n') endRow()
    else if (c !== '\r' || text[i + 1] !== '\n') {
      field += c
      start = false
    }
  }
  if (quoted) throw new CsvError('A quote in this file is never closed.')
  if (field || row.length) endRow()
  return rows
}

/** A name SQL can use without quotes: letters, digits and underscores, not starting with a digit. */
export function sqlName(raw: string, fallback: string): string {
  const name = raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return !name ? fallback : /^\d/.test(name) ? `_${name}` : name
}

function typeOf(values: string[]): StoredType {
  const filled = values.filter((v) => v !== '')
  if (!filled.length) return 'TEXT'
  // A leading zero means it's a code, such as a phone number or a PIN, and not a number.
  if (filled.every((v) => /^-?(0|[1-9]\d{0,14})$/.test(v))) return 'INTEGER'
  return filled.every((v) => /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(v)) ? 'REAL' : 'TEXT'
}

/** Turn a CSV file into a table. The first line names the columns, and empty fields become NULL. */
export function readCsv(text: string): { columns: Column[]; rows: Row[] } {
  const [header, ...body] = splitCsv(text)
  if (!header) throw new CsvError('This file is empty.')
  if (!body.length) throw new CsvError('This file has column names but no rows.')
  if (body.length > MAX_ROWS) throw new CsvError(`This file has ${body.length.toLocaleString('en-US')} rows. The limit is ${MAX_ROWS.toLocaleString('en-US')}.`)
  const uneven = body.findIndex((r) => r.length !== header.length)
  if (uneven >= 0) throw new CsvError(`Row ${uneven + 1} has ${body[uneven].length} fields, but there are ${header.length} columns.`)
  const names: string[] = []
  header.forEach((raw, i) => {
    const wanted = sqlName(raw, `column${i + 1}`)
    let name = wanted
    for (let n = 2; names.includes(name); n++) name = `${wanted}_${n}`
    names.push(name)
  })
  const columns = names.map((name, i): Column => ({ name, type: typeOf(body.map((r) => r[i])) }))
  const rows = body.map((r) => r.map((v, i) => (v === '' ? null : columns[i].type === 'TEXT' ? v : Number(v))))
  return { columns, rows }
}
