import type { Value } from '../engine/ast.ts'
import { OpenError } from './database.ts'
import type { Collector } from './database.ts'
import type { Entry } from './zip.ts'

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const plain = (xml: string) =>
  xml.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex?: string, digits?: string, name?: string) =>
    hex ? String.fromCodePoint(parseInt(hex, 16)) : digits ? String.fromCodePoint(Number(digits)) : (ENTITIES[name!] ?? all))
    .replace(/_x([0-9A-F]{4})_/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
const attribute = (tag: string, name: string) => new RegExp(`\\s(?:\\w+:)?${name}="([^"]*)"`).exec(tag)?.[1]
/** Every <name …>…</name> in a piece of XML, whatever prefix the program that wrote it uses. */
const elements = (xml: string, name: string) => xml.matchAll(new RegExp(`<(?:\\w+:)?${name}(\\s[^>]*?)?(?:/>|>([\\s\\S]*?)</(?:\\w+:)?${name}>)`, 'g'))
/** The text of a cell can come in several pieces, one for each style. Reading aids for Japanese aren't part of it. */
const textOf = (xml: string) => [...elements(xml.replace(/<(?:\w+:)?rPh[\s\S]*?<\/(?:\w+:)?rPh>/g, ''), 't')].map((m) => plain(m[2] ?? '')).join('')

/** The formats Excel has built in for dates and times */
const DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57])

/** Excel counts days from the end of 1899, and thinks 1900 was a leap year. Some files count from 1904. */
function toDate(serial: number, from1904: boolean): string {
  const days = from1904 ? serial + 1462 : serial < 60 ? serial + 1 : serial
  const date = new Date(Math.round((days - 25_569) * 86_400) * 1000)
  if (Number.isNaN(date.getTime())) return String(serial)
  const text = date.toISOString().slice(0, 19).replace('T', ' ')
  return serial < 1 && serial >= 0 ? text.slice(11) : text.endsWith(' 00:00:00') ? text.slice(0, 10) : text
}

/** `BC12` is column 54, counting from 0. */
const columnOf = (ref: string) => [...ref.replace(/\d+$/, '')].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1

/** Reads every sheet of an Excel workbook as a table. The first full row is taken as the names of the columns. */
export async function readXlsx(entries: Entry[], collector: Collector, one: string): Promise<Collector> {
  const files = new Map(entries.map((e) => [e.name.replace(/^\//, ''), e]))
  const read = async (name: string) => {
    const file = files.get(name)
    return file ? new TextDecoder().decode(await file.read()) : ''
  }
  const workbook = await read('xl/workbook.xml')
  const targets = new Map([...elements(await read('xl/_rels/workbook.xml.rels'), 'Relationship')].map((m) => [attribute(m[1], 'Id'), attribute(m[1], 'Target') ?? '']))
  const strings = [...elements(await read('xl/sharedStrings.xml'), 'si')].map((m) => textOf(m[2] ?? ''))
  const from1904 = /date1904="(1|true)"/.test(workbook)

  const styles = await read('xl/styles.xml')
  const custom = new Map([...elements(styles, 'numFmt')].map((m) => [Number(attribute(m[1], 'numFmtId')), plain(attribute(m[1], 'formatCode') ?? '')]))
  const isDate = (id: number) => {
    const code = custom.get(id)
    return code === undefined ? DATE_FORMATS.has(id) : /[ymdhs]/i.test(code.replace(/"[^"]*"|\\.|\[[^\]]*\]|General/gi, ''))
  }
  const dates = [...elements([...elements(styles, 'cellXfs')][0]?.[2] ?? '', 'xf')].map((m) => isDate(Number(attribute(m[1] ?? '', 'numFmtId') ?? 0)))

  const sheets = [...elements(workbook, 'sheet')].map((m) => ({ name: plain(attribute(m[1], 'name') ?? 'Sheet'), target: targets.get(attribute(m[1], 'id')) ?? '' }))
  for (const { name, target } of sheets) {
    const rows: Value[][] = []
    const xml = await read(target.startsWith('/') ? target.slice(1) : `xl/${target}`)
    for (const [, , cells] of elements(xml, 'row')) {
      const row: Value[] = []
      for (const [, tag = '', inside = ''] of elements(cells ?? '', 'c')) {
        const ref = attribute(tag, 'r')
        const at = ref ? columnOf(ref) : row.length
        const type = attribute(tag, 't')
        const raw = [...elements(inside, 'v')][0]?.[2]
        while (row.length < at) row.push(null)
        row[at] = type === 'inlineStr' ? textOf(inside)
          : raw === undefined || type === 'e' ? null
          : type === 's' ? (strings[Number(raw)] ?? null)
          : type === 'str' || type === 'd' ? plain(raw)
          : dates[Number(attribute(tag, 's') ?? 0)] && type !== 'b' ? toDate(Number(raw), from1904) : Number(raw)
        if (row[at] === '') row[at] = null
      }
      if (row.some((v) => v !== null)) rows.push(row)
    }
    if (rows.length < 2) continue
    // A title or a note above the table fills fewer cells than the row of names does.
    const filled = (row: Value[]) => row.filter((v) => v !== null).length
    const widest = Math.max(...rows.slice(0, 50).map(filled))
    const top = Math.max(0, rows.findIndex((r) => filled(r) >= widest * 0.6))
    const [names, ...data] = rows.slice(top)
    const width = rows.slice(top).reduce((most, r) => Math.max(most, r.length), 0)
    const used = Array.from({ length: width }, (_, i) => i).filter((i) => (names[i] ?? null) !== null || data.some((r) => (r[i] ?? null) !== null))
    const table = collector.table(sheets.length === 1 && /^sheet ?\d*$/i.test(name) ? one : name, used.map((i, n) => ({ name: String(names[i] ?? `column${n + 1}`), type: 'any' })))
    const at = used.map((_, i) => i)
    for (const row of data) collector.row(table, at, used.map((i) => row[i] ?? null))
    if (used.some((i) => String(names[i]).toLowerCase() === 'id')) collector.index(table.name, ['id'])
  }
  if (!collector.tables.length) throw new OpenError('No sheet in this workbook has a row of column names with data under it.')
  return collector
}
