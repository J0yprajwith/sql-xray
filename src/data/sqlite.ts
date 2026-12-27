import type { Value } from '../engine/ast.ts'
import { Collector, OpenError, binary } from './database.ts'
import { Script, declared } from './script.ts'
import type { TableDef } from './script.ts'

/*
 * Reads the tables out of a SQLite file, following https://www.sqlite.org/fileformat2.html.
 *
 * The file is a list of pages of equal size. Every table is a B-tree of pages: interior pages point to other pages,
 * and leaf pages hold the rows. Page 1 is a table too. It lists all the others, with the CREATE statement of each.
 */

const MAGIC = 'SQLite format 3\0'

export const isSqlite = (bytes: Uint8Array) => bytes.length >= 100 && [...MAGIC].every((c, i) => bytes[i] === c.charCodeAt(0))

type Fields = (Value | undefined)[]

/** Some whole numbers are too big to be exact in JavaScript. Those keep their digits as text. */
const exact = (big: bigint): Value => (big >= Number.MIN_SAFE_INTEGER && big <= Number.MAX_SAFE_INTEGER ? Number(big) : String(big))

/** Bytes, with the number formats SQLite uses. */
class Bytes {
  bytes: Uint8Array
  view: DataView
  constructor(bytes: Uint8Array) {
    this.bytes = bytes
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  /** A whole number of one to nine bytes. Seven bits of each byte count, and the first bit says whether more follow. */
  varint(at: number): [value: number, next: number] {
    let value = 0
    for (let i = 0; i < 8; i++) {
      const byte = this.view.getUint8(at + i)
      value = value * 128 + (byte & 127)
      if (byte < 128) return [value, at + i + 1]
    }
    return [value * 256 + this.view.getUint8(at + 8), at + 9]
  }

  /** The number of a row. It can be negative or very large, and then it takes up all nine bytes. */
  rowid(at: number): [value: Value, next: number] {
    const [value, next] = this.varint(at)
    if (next - at < 8) return [value, next]
    let big = 0n
    for (let i = at; i < next; i++) big = i - at === 8 ? (big << 8n) | BigInt(this.bytes[i]) : (big << 7n) | BigInt(this.bytes[i] & 127)
    return [exact(BigInt.asIntN(64, big)), next]
  }

  integer(at: number, length: number): Value {
    if (length === 8) return exact(this.view.getBigInt64(at))
    let value = this.view.getInt8(at)
    for (let i = 1; i < length; i++) value = value * 256 + this.bytes[at + i]
    return value
  }
}

class File extends Bytes {
  pageSize: number
  /** Bytes of a page that hold data. Some programs keep a few at the end for themselves. */
  usable: number
  decoder: TextDecoder

  constructor(bytes: Uint8Array) {
    super(bytes)
    const size = this.view.getUint16(16)
    this.pageSize = size === 1 ? 65536 : size
    this.usable = this.pageSize - bytes[20]
    this.decoder = new TextDecoder({ 2: 'utf-16le', 3: 'utf-16be' }[this.view.getUint32(56)] ?? 'utf-8')
    if (this.pageSize < 512 || (this.pageSize & (this.pageSize - 1)) !== 0) throw new OpenError('This SQLite file is damaged: its page size makes no sense.')
  }

  /** Every record in a B-tree, in order. Stops when `visit` returns false. */
  walk(page: number, visit: (rowid: Value, fields: () => Fields) => boolean, seen = new Set<number>()): boolean {
    const start = (page - 1) * this.pageSize
    if (page < 1 || start + this.pageSize > this.bytes.length || seen.has(page)) throw new OpenError('This SQLite file is damaged or was not copied completely.')
    seen.add(page) // in a damaged file, pages can point at each other in a circle
    const at = page === 1 ? start + 100 : start
    const kind = this.bytes[at]
    if (![2, 5, 10, 13].includes(kind)) throw new OpenError('This SQLite file is damaged: a page that should hold rows holds something else.')
    const interior = kind === 2 || kind === 5
    const isTable = kind === 5 || kind === 13
    const cells = this.view.getUint16(at + 3)
    const pointers = at + (interior ? 12 : 8)
    for (let i = 0; i < cells; i++) {
      let cell = start + this.view.getUint16(pointers + i * 2)
      if (interior) {
        if (!this.walk(this.view.getUint32(cell), visit, seen)) return false
        cell += 4
        if (isTable) continue // only a key, to steer searches
      }
      const [size, afterSize] = this.varint(cell)
      const [rowid, body] = isTable ? this.rowid(afterSize) : [0, afterSize]
      if (!visit(rowid, () => this.record(this.payload(body, size, isTable)))) return false
    }
    return !interior || this.walk(this.view.getUint32(at + 8), visit, seen)
  }

  /** The bytes of one record. Long ones continue on a chain of overflow pages. */
  payload(at: number, size: number, isTable: boolean): Uint8Array {
    const { usable } = this
    const most = isTable ? usable - 35 : Math.floor(((usable - 12) * 64) / 255) - 23
    if (size <= most) return this.bytes.subarray(at, at + size)
    const least = Math.floor(((usable - 12) * 32) / 255) - 23
    const fit = least + ((size - least) % (usable - 4))
    let local = fit <= most ? fit : least
    if (size > this.bytes.length) throw new OpenError('This SQLite file is damaged: a row claims to be longer than the file.')
    const out = new Uint8Array(size)
    out.set(this.bytes.subarray(at, at + local))
    let next = this.view.getUint32(at + local)
    while (local < size) {
      const start = (next - 1) * this.pageSize
      if (next < 1 || start + this.pageSize > this.bytes.length) throw new OpenError('This SQLite file is damaged or was not copied completely.')
      const part = this.bytes.subarray(start + 4, start + 4 + Math.min(usable - 4, size - local))
      out.set(part, local)
      local += part.length
      next = this.view.getUint32(start)
    }
    return out
  }

  /** A record starts with the type of every field, followed by the fields themselves. */
  record(bytes: Uint8Array): Fields {
    const reader = new Bytes(bytes)
    const [headerSize, first] = reader.varint(0)
    const out: Fields = []
    let body = headerSize
    for (let at = first; at < headerSize; ) {
      let type: number
      ;[type, at] = reader.varint(at)
      if (type === 0) out.push(null)
      else if (type <= 6) {
        const length = [0, 1, 2, 3, 4, 6, 8][type]
        out.push(reader.integer(body, length))
        body += length
      } else if (type === 7) {
        out.push(reader.view.getFloat64(body))
        body += 8
      } else if (type === 8 || type === 9) out.push(type - 8)
      else {
        const length = (type - (type % 2 ? 13 : 12)) / 2
        out.push(type % 2 ? this.decoder.decode(bytes.subarray(body, body + length)) : binary(length))
        body += length
      }
    }
    return out
  }
}

export function readSqlite(bytes: Uint8Array, collector = new Collector()): Collector {
  try {
    return read(bytes, collector)
  } catch (error) {
    // A length or a pointer that leads past the end of the file.
    if (error instanceof RangeError) throw new OpenError('This SQLite file is damaged or was not copied completely.')
    throw error
  }
}

function read(bytes: Uint8Array, collector: Collector): Collector {
  const file = new File(bytes)
  const schema: { type: string; name: string; table: string; root: number; sql: string }[] = []
  file.walk(1, (_, fields) => {
    const [type, name, table, root, sql] = fields()
    schema.push({ type: String(type), name: String(name), table: String(table), root: Number(root ?? 0), sql: String(sql ?? '') })
    return true
  })

  // Search indexes keep their data in extra tables with names like posts_content. Those aren't for people to read.
  const virtual = schema.filter((s) => s.type === 'table' && /^\s*create\s+virtual/i.test(s.sql)).map((s) => s.name)
  for (const s of schema) {
    if (s.type === 'view') collector.view(s.name, s.sql.replace(/^\s*CREATE\s+(TEMP(ORARY)?\s+)?VIEW/i, 'CREATE OR REPLACE VIEW'))
    if (s.type !== 'table' || s.name.startsWith('sqlite_')) continue
    if (virtual.includes(s.name)) {
      collector.skipped('table')
      continue
    }
    if (virtual.some((v) => s.name.startsWith(`${v}_`))) continue
    const def = define(s.sql, s.name)
    if (def) fill(file, s.root, def, collector)
    else collector.skipped('table')
  }
  for (const s of schema) {
    if (s.type !== 'index' || !s.sql) continue
    const script = new Script(s.sql)
    while (!script.done && !script.take('ON')) script.peek() ? script.word() : script.name() || script.i++
    script.name()
    collector.index(s.table, script.names())
  }
  if (!collector.tables.length && bytes[18] === 2) {
    throw new OpenError('This SQLite file looks empty. The program using it may keep new data in a second file ending in -wal. Close that program and try again.')
  }
  if (bytes[18] === 2) collector.notes.push('This database can keep its newest rows in a second file ending in -wal, which a web page has no way to see. If rows are missing, close the program that uses the database and open it again here.')
  return collector
}

function define(sql: string, name: string): TableDef | null {
  const script = new Script(sql)
  script.escapes = false
  if (!script.take('CREATE')) return null
  while (!script.done && script.peek() !== 'TABLE') script.word()
  script.word()
  script.name()
  return script.table(name)
}

function fill(file: File, root: number, def: TableDef, collector: Collector) {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
  const position = (name: string) => def.columns.findIndex((c) => same(c.name, name))
  const shown = def.columns.map((c, i) => ({ ...c, i })).filter((c) => c.generated !== 'virtual')
  const table = collector.table(def.name, shown.map((c) => ({ name: c.name, type: declared(c.type) === 'bytes' ? 'any' : declared(c.type) })))
  if (shown.length < def.columns.length) collector.notes.push(`${def.name} has columns that are worked out from others and not stored, so they were left out.`)

  // A column that is exactly INTEGER PRIMARY KEY is another name for the row's number, and its own field is left empty.
  const alias = def.key.length === 1 && /^integer$/i.test(def.columns[position(def.key[0])]?.type ?? '') ? position(def.key[0]) : -1
  // Without row numbers, the key columns come first and the rest follow.
  const keyed = /WITHOUT\s+ROWID/i.test(def.options)
  const key = keyed ? [...new Set(def.key.map(position))] : []
  const order = [...key.map((i) => shown.find((c) => c.i === i)!), ...shown.filter((c) => !key.includes(c.i))]
  const at = order.map((c) => shown.indexOf(c))

  file.walk(root, (rowid, fields) => {
    if (collector.full(table)) return true
    const values = fields()
    // Rows from before ALTER TABLE ADD COLUMN are shorter. The new column's default stands in.
    collector.row(table, at, order.map((c, i) => (c.i === alias && !keyed && (values[i] ?? null) === null ? rowid : values[i] === undefined ? c.fallback : values[i]!)))
    return true
  })

  collector.key(def.name, def.key)
  for (const columns of def.indexes) collector.index(def.name, columns)
  for (const l of def.links) if (l.columns.length === 1) collector.link(def.name, l.columns[0], l.toTable, l.toColumns[0] ?? null)
}
