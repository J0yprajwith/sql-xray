import type { Row, StoredType } from '../engine/ast.ts'
import type { Column } from '../engine/catalog.ts'
import { plainName } from '../engine/names.ts'

import { MAX_ROWS, OpenError } from './database.ts'

export class CsvError extends OpenError {}

/** Split CSV text into fields, following RFC 4180: quotes can hold commas, line breaks and doubled quotes. */
export function splitCsv(text: string, separator = ','): string[][] {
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
    } else if (c === separator) endField()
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

function typeOf(values: string[]): StoredType {
  const filled = values.filter((v) => v !== '')
  if (!filled.length) return 'TEXT'
  // A leading zero means it's a code, such as a phone number or a PIN, and not a number.
  if (filled.every((v) => /^-?(0|[1-9]\d{0,14})$/.test(v))) return 'INTEGER'
  return filled.every((v) => /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(v)) ? 'REAL' : 'TEXT'
}

/** Turn a CSV file into a table. The first line names the columns, and empty fields become NULL. */
export function readCsv(text: string): { columns: Column[]; rows: Row[]; total: number } {
  // Excel uses semicolons in countries that write 1,5 for one and a half, and some programs use tabs.
  const line = text.slice(0, text.indexOf('\n') < 0 ? undefined : text.indexOf('\n')).replace(/"[^"]*"/g, '')
  const separator = [',', ';', '\t', '|'].map((s) => [line.split(s).length, s] as const).reduce((a, b) => (b[0] > a[0] ? b : a))[1]
  const [header, ...all] = splitCsv(text, separator)
  const body = all.slice(0, MAX_ROWS)
  if (!header) throw new CsvError('This file is empty.')
  if (!body.length) throw new CsvError('This file has column names but no rows.')
  const uneven = body.findIndex((r) => r.length !== header.length)
  if (uneven >= 0) throw new CsvError(`Row ${uneven + 1} has ${body[uneven].length} fields, but there are ${header.length} columns.`)
  const names: string[] = []
  header.forEach((raw, i) => {
    const wanted = plainName(raw, `column${i + 1}`)
    let name = wanted
    for (let n = 2; names.includes(name); n++) name = `${wanted}_${n}`
    names.push(name)
  })
  const columns = names.map((name, i): Column => ({ name, type: typeOf(body.map((r) => r[i])) }))
  const rows = body.map((r) => r.map((v, i) => (v === '' ? null : columns[i].type === 'TEXT' ? v : Number(v))))
  return { columns, rows, total: all.length }
}
