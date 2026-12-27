import type { Row } from '../engine/ast.ts'
import type { Column } from '../engine/catalog.ts'
import { plainName } from '../engine/names.ts'

import { MAX_ROWS, OpenError } from './database.ts'
import { tidy } from './tidy.ts'
import type { Tidied } from './tidy.ts'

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

const isValue = (v: string) => /^[+-]?[\d.,]*\d%?$|^\d{4}-\d\d-\d\d/.test(v.trim())

/** Whether the first line is a row like the others instead of the names of the columns: 1,Asha,200 above 2,Bela,300. */
function lacksNames(first: string[], rest: string[][]): boolean {
  const values = first.map((v, i) => isValue(v) && rest.slice(0, 20).every((r) => (r[i] ?? '').trim() === '' || isValue(r[i])))
  const numbers = first.filter((_, i) => values[i]).map(Number)
  if (!numbers.length) return false
  // Years, months or days across the top are names after all.
  const steps = numbers.length > 1 && numbers.every((n, i) => Number.isInteger(n) && (i === 0 || n === numbers[i - 1] + 1 || n === numbers[i - 1] - 1))
  const years = numbers.every((n) => Number.isInteger(n) && n >= 1900 && n <= 2100)
  return !steps && !(years && first.some((v) => !isValue(v)))
}

export interface Csv {
  columns: Column[]
  rows: Row[]
  /** How many rows the file has, which can be more than were kept. */
  total: number
  /** What was changed or guessed on the way in. */
  notes: string[]
}

const list = (names: string[]) => `${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}`
const count = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

/** Turn a CSV file into a table. The first line names the columns, and empty fields become NULL. */
export function readCsv(text: string): Csv {
  // Excel uses semicolons in countries that write 1,5 for one and a half, and some programs use tabs.
  // The one that cuts the most lines into the same number of parts is the separator.
  const top = text.slice(0, 20_000).split('\n').slice(0, 20).map((l) => l.replace(/"[^"]*"/g, '')).filter((l) => l.trim())
  const even = (s: string) => {
    const parts = top.map((l) => l.split(s).length)
    return Math.max(...parts.map((n) => (n > 1 ? parts.filter((m) => m === n).length + n / 1000 : 0)))
  }
  const separator = [',', ';', '\t', '|'].reduce((a, b) => (even(b) > even(a) ? b : a))
  const all = splitCsv(text, separator)
  if (!all.length) throw new CsvError('This file is empty.')
  const notes: string[] = []

  // The table is as wide as most of its lines. Shorter ones above it are a title.
  const filled = (r: string[]) => r.filter((v) => v.trim() !== '').length
  const widths = new Map<number, number>()
  for (const r of all.slice(0, 200)) widths.set(r.length, (widths.get(r.length) ?? 0) + 1)
  const usual = [...widths].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0]
  let start = 0
  while (start < Math.min(all.length - 1, 20) && usual > 1 && (all[start].length < usual || filled(all[start]) <= 1) && filled(all[start]) < usual / 2 + 0.5) start++
  if (start) notes.push(`${count(start, 'line', 'lines')} above the names of the columns ${start === 1 ? 'was' : 'were'} left out.`)

  let header = all[start]
  let body = all.slice(start + 1)
  if (lacksNames(header, body)) {
    body = all.slice(start)
    header = header.map((_, i) => `column${i + 1}`)
    notes.push("This file doesn't name its columns, so they're called column1, column2 and so on.")
  }
  if (!body.length) throw new CsvError('This file has column names but no rows.')
  const total = body.length
  body = body.slice(0, MAX_ROWS)

  // Commas at the end of a line make columns with nothing in them.
  while (header.length > 1 && header.at(-1)!.trim() === '' && body.every((r) => (r[header.length - 1] ?? '').trim() === '')) header = header.slice(0, -1)
  const short = body.filter((r) => r.length < header.length).length
  const long = body.filter((r) => r.slice(header.length).some((v) => v.trim() !== ''))
  if (short) notes.push(`${count(short, 'row has', 'rows have')} fewer values than there are columns. The missing ones are NULL.`)
  if (long.length) {
    if (long.length > body.length / 2) throw new CsvError(`Most rows have more values than the ${header.length} columns named in the first line. Check that the names are complete.`)
    notes.push(`${count(long.length, 'row has', 'rows have')} more values than there are columns, starting with row ${(body.indexOf(long[0]) + 1).toLocaleString('en-US')}. The extra ones were left out. A comma inside a value needs quotes around the value.`)
  }

  const names: string[] = []
  header.forEach((raw, i) => {
    const wanted = plainName(raw, `column${i + 1}`)
    let name = wanted
    for (let n = 2; names.includes(name); n++) name = `${wanted}_${n}`
    names.push(name)
  })
  const settled = names.map((_, i) => tidy(body.map((r) => r[i] ?? ''), separator === ';', /^\s/.test(header[i])))
  const changed = (what: Tidied['change']) => names.filter((_, i) => settled[i].change === what)
  const say = (what: Tidied['change'], sentence: (names: string) => string) => changed(what).length && notes.push(sentence(list(changed(what))))
  say('number', (n) => `Commas, currency signs and marks for missing values were removed so these count as numbers: ${n}.`)
  say('percent', (n) => `The % signs were removed so these count as numbers, and 19% is 19: ${n}.`)
  say('date', (n) => `Dates were rewritten as year-month-day so they sort and compare correctly: ${n}.`)
  say('boolean', (n) => `true is 1 and false is 0 here: ${n}.`)
  say('unclear date', (n) => `These dates could be read as day first or month first, so they were left as text: ${n}.`)
  const columns = names.map((name, i): Column => ({ name, type: settled[i].type }))
  return { columns, rows: body.map((_, r) => settled.map((s) => s.values[r])), total, notes }
}
