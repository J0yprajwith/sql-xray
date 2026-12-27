import type { Value } from '../engine/ast.ts'
import { splitCsv } from './csv.ts'
import { Collector, OpenError, workOut } from './database.ts'
import type { Declared, RawTable } from './database.ts'

const NAME = /[\p{L}_][\p{L}\p{M}\p{N}_$]*/uy
const NUMBER = /[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/y
const DOLLAR = /\$([\p{L}_][\p{L}\p{N}_]*)?\$/uy
const GO = /\s*GO\s*(?=\r?\n|$)/iy

/** What a column definition can hold after its type. */
const AFTER_TYPE = new Set('CONSTRAINT PRIMARY NOT NULL UNIQUE DEFAULT REFERENCES CHECK COLLATE GENERATED AS AUTO_INCREMENT AUTOINCREMENT IDENTITY COMMENT ON'.split(' '))

export interface ColumnDef {
  name: string
  type: string
  key: boolean
  fallback: Value
  /** A column worked out from others. A virtual one isn't stored in the file. */
  generated: 'virtual' | 'stored' | null
}

export interface TableDef {
  name: string
  columns: ColumnDef[]
  key: string[]
  indexes: string[][]
  links: { columns: string[]; toTable: string; toColumns: string[] }[]
  /** Whatever follows the closing bracket. */
  options: string
}

export function declared(type: string): Declared {
  const t = type.toUpperCase()
  if (t.includes('[]')) return 'text'
  if (/^BOOL/.test(t)) return 'bool'
  if (/^(TINY|SMALL|MEDIUM|BIG)?(INT|SERIAL)|^YEAR\b/.test(t)) return 'int'
  if (/^BIT\b/.test(t)) return 'bit'
  if (/^(NUMERIC|DECIMAL|DEC|NUMBER)\s*\(\s*\d+\s*(,\s*0\s*)?\)/.test(t)) return 'whole'
  if (/^(REAL|DOUBLE|FLOAT|NUMERIC|DECIMAL|DEC|NUMBER|MONEY|SMALLMONEY)/.test(t)) return 'real'
  if (/BYTEA|BLOB|BINARY|IMAGE/.test(t)) return 'bytes'
  return /CHAR|TEXT|CLOB|ENUM|SET\b|UUID|UNIQUEIDENTIFIER|JSON|XML/.test(t) ? 'text' : 'any'
}

/**
 * Walks through SQL written for another database. It reads the statements that make and fill tables,
 * and steps over everything else.
 */
export class Script {
  text: string
  i = 0
  /** MySQL uses \ to escape characters inside strings. Standard SQL doesn't. */
  escapes: boolean
  /** SQL Server ends batches with GO on a line of its own, and often leaves out semicolons. */
  batches: boolean

  constructor(text: string) {
    this.text = text
    const top = text.slice(0, 20_000)
    this.escapes = /MySQL dump|MariaDB dump|phpMyAdmin|\bENGINE\s*=|\/\*!\d{5}/i.test(top) || /\)\s*ENGINE\s*=/i.test(text)
    this.batches = /^GO\s*$/im.test(text)
  }

  space() {
    const { text } = this
    for (;;) {
      const c = text.charCodeAt(this.i)
      if (c === 32 || (c >= 9 && c <= 13) || c === 0xfeff || c === 0xa0) this.i++
      else if ((c === 45 && text.charCodeAt(this.i + 1) === 45) || (c === 35 && this.escapes)) this.line()
      else if (c === 47 && text.charCodeAt(this.i + 1) === 42) {
        const end = text.indexOf('*/', this.i + 2)
        this.i = end < 0 ? text.length : end + 2
      } else return
    }
  }
  line() {
    const end = this.text.indexOf('\n', this.i)
    this.i = end < 0 ? this.text.length : end + 1
  }
  get done() {
    return this.i >= this.text.length
  }
  match(pattern: RegExp): string | null {
    pattern.lastIndex = this.i
    const found = pattern.exec(this.text)
    if (!found) return null
    this.i += found[0].length
    return found[0]
  }
  /** The next word in capitals, without moving past it. */
  peek(): string {
    this.space()
    NAME.lastIndex = this.i
    return NAME.exec(this.text)?.[0].toUpperCase() ?? ''
  }
  word(): string {
    this.space()
    return this.match(NAME)?.toUpperCase() ?? ''
  }
  take(...words: string[]): boolean {
    const start = this.i
    for (const w of words) {
      if (this.peek() !== w) return (this.i = start), false
      this.word()
    }
    return true
  }
  takeChar(c: string): boolean {
    this.space()
    if (this.text[this.i] !== c) return false
    this.i++
    return true
  }

  /** Everything up to the closing quote. Two quotes in a row stand for one. */
  quoted(close: string, escapes = false): string {
    let out = ''
    for (;;) {
      const end = this.text.indexOf(close, this.i)
      if (end < 0) throw new OpenError('This file stops in the middle of a string, so it may be cut short.')
      const slash = escapes ? this.text.indexOf('\\', this.i) : -1
      if (slash >= 0 && slash < end) {
        const c = this.text[slash + 1]
        out += this.text.slice(this.i, slash) + ({ n: '\n', t: '\t', r: '\r', 0: '\0', b: '\b', Z: '\x1a' }[c] ?? c)
        this.i = slash + 2
        continue
      }
      out += this.text.slice(this.i, end)
      this.i = end + 1
      if (this.text[this.i] !== close) return out
      out += close
      this.i++
    }
  }
  /** One name, or the last part of schema.table. */
  name(): string {
    let name = ''
    do {
      this.space()
      const c = this.text[this.i]
      if (c === '"' || c === '`' || c === '[' || c === "'") {
        this.i++
        name = this.quoted(c === '[' ? ']' : c)
      } else name = this.match(NAME) ?? ''
    } while (name && this.takeChar('.'))
    return name
  }
  names(): string[] {
    const names: string[] = []
    if (!this.takeChar('(')) return names
    while (!this.done && !this.takeChar(')')) {
      const name = this.name()
      if (name) names.push(name)
      this.over([',', ')']) // a length, a direction or an expression
      this.takeChar(',')
    }
    return names
  }

  /** Step over whatever comes before one of these characters, keeping out of strings, comments and brackets. */
  over(stop: string[]) {
    const { text } = this
    for (let depth = 0; !this.done; ) {
      const c = text[this.i]
      if (depth === 0 && stop.includes(c)) return
      if (c === "'") this.i++, this.quoted("'", this.escapes)
      else if (c === '"' || c === '`') this.i++, this.quoted(c)
      else if (c === '$' && !this.escapes) {
        const tag = this.match(DOLLAR)
        if (tag) {
          const end = text.indexOf(tag, this.i)
          this.i = end < 0 ? text.length : end + tag.length
        } else this.i++
      } else if ((c === '-' && text[this.i + 1] === '-') || (c === '/' && text[this.i + 1] === '*')) this.space()
      else if (c === '\n' && stop.includes(';') && this.ends()) return
      else {
        if (c === '(') depth++
        else if (c === ')') depth--
        this.i++
      }
    }
  }
  /** Whether a GO comes next, on a line of its own. */
  ends(): boolean {
    GO.lastIndex = this.i
    return this.batches && GO.test(this.text)
  }
  /** Step over the rest of this statement. */
  skip() {
    this.over([';'])
    if (this.ends()) this.match(GO)
    else this.takeChar(';')
  }
  /** Step over a trigger or a function. Its body has statements of its own, and they aren't ours to run. */
  skipBody() {
    for (let depth = 0; !this.done; ) {
      this.space()
      const word = this.match(NAME)?.toUpperCase()
      if (word === 'BEGIN' || word === 'CASE') depth++
      else if (word === 'END') {
        if (!['IF', 'LOOP', 'WHILE', 'REPEAT'].includes(this.peek())) depth--
        this.take('CASE')
      } else if (!word) {
        if (this.text[this.i] === ';' && depth <= 0) return void this.i++
        const c = this.text[this.i]
        if (c === "'" || c === '"' || c === '`' || c === '$') this.over([';', '(', ')', ',', ' ', '\n'])
        else this.i++
      }
      if (this.batches && depth <= 0 && this.match(GO) !== null) return
    }
  }

  /** A string, a number, NULL and the like, whatever comes after it. */
  literal(): Value | undefined {
    this.space()
    let out: Value | undefined
    const c = this.text[this.i]
    if (c === "'") {
      this.i++
      out = this.quoted("'", this.escapes)
    } else if (c === '(') {
      this.i++
      out = this.value()
      this.space()
      if (!this.takeChar(')')) out = undefined
    } else if ((c >= '0' && c <= '9') || c === '-' || c === '+' || c === '.') {
      const hex = this.match(/0x[0-9a-fA-F]*/y)
      if (hex) out = `\\x${hex.slice(2)}`
      else {
        const n = this.match(NUMBER)
        // Longer whole numbers don't fit in a JavaScript number, so keep the digits.
        out = n === null ? undefined : /^[+-]?\d{16,}$/.test(n) ? n.replace('+', '') : Number(n)
      }
    } else {
      const start = this.i
      const word = this.word()
      const next = this.text[this.i]
      if (/^(DATE|TIME|TIMESTAMP|TIMESTAMPTZ)$/.test(word) && /^\s*'/.test(this.text.slice(this.i, this.i + 9))) out = this.literal() // DATE '2026-03-15'
      else if (next === "'") {
        this.i++
        const body = this.quoted("'", word === 'E' || (this.escapes && word !== 'X'))
        out = word === 'X' ? `\\x${body}` : word === 'B' ? parseInt(body, 2) : body
      } else if (word.startsWith('_')) out = this.value()
      else if (word === 'NULL' || word === 'DEFAULT') out = null
      else if (word === 'TRUE' || word === 'FALSE') out = word === 'TRUE' ? 1 : 0
      else if (word === 'CAST' && this.takeChar('(')) {
        out = this.literal()
        this.over([')'])
        this.takeChar(')')
      } else if (word === 'REPLACE' && this.takeChar('(')) {
        // sqlite3 writes line breaks as replace('one\ntwo', '\n', char(10)).
        const [text, from, to] = [this.value(), this.takeChar(',') && this.value(), this.takeChar(',') && this.value()]
        out = this.takeChar(')') && typeof text === 'string' && typeof from === 'string' && typeof to === 'string' ? text.replaceAll(from, to) : undefined
      } else if (word === 'CHAR' && this.takeChar('(')) {
        const code = this.value()
        out = this.takeChar(')') && typeof code === 'number' ? String.fromCharCode(code) : undefined
      } else this.i = start
    }
    return out
  }

  /** One value in an INSERT. Anything that has to be worked out goes to the engine, and comes back as undefined if that can't do it either. */
  value(): Value | undefined {
    this.space()
    const start = this.i
    let out = this.literal()
    // '2026-01-01'::date is the text with a type after it. Anything else left over is a sum of some kind.
    this.space()
    if (this.text.startsWith('::', this.i)) this.over([',', ')'])
    if (this.text[this.i] !== ',' && this.text[this.i] !== ')') {
      this.over([',', ')'])
      out = undefined
    }
    if (out === undefined && this.worked++ < 20_000) out = workOut(this.text.slice(start, this.i))
    return out
  }
  private worked = 0

  /** The brackets of a CREATE TABLE, with the name already read. */
  table(name: string): TableDef | null {
    const def: TableDef = { name, columns: [], key: [], indexes: [], links: [], options: '' }
    if (!this.takeChar('(')) return null
    while (!this.done && !this.takeChar(')')) {
      if (!this.constraint(def)) {
        const column = this.column(def)
        if (!column) return null
        def.columns.push(column)
      }
      this.over([',', ')'])
      this.takeChar(',')
    }
    const start = this.i
    this.over([';'])
    def.options = this.text.slice(start, this.i)
    return def.columns.length ? def : null
  }

  /** PRIMARY KEY, UNIQUE, FOREIGN KEY or KEY on a line of its own. */
  constraint(def: TableDef): boolean {
    const start = this.i
    const named = this.take('CONSTRAINT')
    if (named && !['PRIMARY', 'FOREIGN', 'UNIQUE', 'CHECK'].includes(this.peek())) this.name()
    const reset = () => ((this.i = start), false)
    switch (this.peek()) {
      case 'PRIMARY':
        if (!this.take('PRIMARY', 'KEY')) return reset()
        while (this.peek()) this.word() // CLUSTERED, USING BTREE
        def.key = this.names()
        return true
      case 'FOREIGN': {
        if (!this.take('FOREIGN', 'KEY')) return reset()
        this.space()
        if (this.text[this.i] !== '(') this.name()
        const columns = this.names()
        if (this.take('REFERENCES')) def.links.push({ columns, toTable: this.name(), toColumns: this.names() })
        return true
      }
      case 'UNIQUE': case 'KEY': case 'INDEX': {
        const kind = this.word()
        const more = kind === 'UNIQUE' && (this.take('KEY') || this.take('INDEX'))
        this.space()
        // `key text` is a column called key. KEY `name` (columns) is an index.
        if (kind !== 'UNIQUE' && !['`', '(', '['].includes(this.text[this.i])) return reset()
        if (more || kind !== 'UNIQUE') {
          if (this.text[this.i] !== '(') this.name()
        }
        while (this.peek()) this.word()
        def.indexes.push(this.names())
        return true
      }
      case 'CHECK': case 'EXCLUDE': case 'FULLTEXT': case 'SPATIAL': case 'LIKE': case 'PERIOD':
        this.word()
        if (named || ['(', '`'].includes(this.text[(this.space(), this.i)]) || /^\s*(KEY|INDEX|USING|FOR)\b/i.test(this.text.slice(this.i, this.i + 12))) return true
        return reset()
      default: return reset()
    }
  }

  column(def: TableDef): ColumnDef | null {
    const name = this.name()
    if (!name) return null
    this.space()
    const start = this.i
    while (!AFTER_TYPE.has(this.peek())) {
      this.space()
      const c = this.text[this.i]
      if (c === undefined || c === ',' || c === ')') break
      if (c === '(') this.i++, this.over([')']), this.i++
      else if (c === '[' || c === '"' || c === '`') this.i++, this.quoted(c === '[' ? ']' : c)
      else if (this.match(NAME) === null) this.i++
    }
    const column: ColumnDef = { name, type: this.text.slice(start, this.i).replace(/^\[([^\]]+)\]/, '$1').trim(), key: false, fallback: null, generated: null }
    for (;;) {
      this.space()
      const c = this.text[this.i]
      if (c === undefined || c === ',' || c === ')') return column
      const word = this.word()
      if (word === 'PRIMARY') this.take('KEY'), (column.key = true), (def.key = [name])
      else if (word === 'UNIQUE') def.indexes.push([name])
      else if (word === 'REFERENCES') def.links.push({ columns: [name], toTable: this.name(), toColumns: this.names() })
      else if (word === 'DEFAULT') {
        const before = this.i
        const literal = this.match(/\s*(NULL|'(?:[^']|'')*'|[+-]?\d+(?:\.\d+)?)/iy)?.trim()
        this.i = before
        column.fallback = !literal || /^null$/i.test(literal) ? null : literal[0] === "'" ? literal.slice(1, -1).replaceAll("''", "'") : Number(literal)
        this.space()
        if (this.text[this.i] === '(') this.i++, this.over([')']), this.i++
        else if (this.text[this.i] === "'") this.i++, this.quoted("'", this.escapes)
        else this.match(/[^\s,()]+/y), this.text[this.i] === '(' && (this.i++, this.over([')']), this.i++)
      } else if (word === 'AS') {
        if (this.takeChar('(')) {
          this.over([')'])
          this.i++
          column.generated = this.take('STORED') || this.take('PERSISTED') ? 'stored' : 'virtual'
        }
      } else if (!word) {
        if (c === '(') this.i++, this.over([')']), this.i++
        else if (c === "'") this.i++, this.quoted("'", this.escapes)
        else this.i++
      }
    }
  }
}

/** mysqldump keeps views in comments that only MySQL reads. Their marks can end up around the query. */
const uncomment = (sql: string) => sql.replace(/\/\*!\d*|\*\//g, ' ')

const COPY_ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v' }
const uncopy = (field: string): Value =>
  field === '\\N' ? null : field.includes('\\') ? field.replace(/\\(.)/gs, (_, c: string) => COPY_ESCAPES[c] ?? c) : field

/** Reads the tables out of a SQL script, such as the output of pg_dump, mysqldump or .dump. */
export function readScript(text: string, collector = new Collector()): Collector {
  const s = new Script(text)
  let tables = new Map<string, RawTable>()
  const key = (name: string) => name.toLowerCase()

  const target = (name: string, columns: string[], width: number): { table: RawTable; at: number[] } => {
    let table = tables.get(key(name))
    if (!table) {
      // The file fills a table without making it. The column names in the INSERT are all there is to go on.
      const names = columns.length ? columns : Array.from({ length: width }, (_, i) => `column${i + 1}`)
      table = collector.table(name, names.map((n) => ({ name: n, type: 'any' })))
      tables.set(key(name), table)
    }
    if (columns.length) return { table, at: columns.map((c) => table.columns.findIndex((d) => key(d.name) === key(c))) }
    // Without a column list, calculated columns may or may not be among the values.
    const all = table.columns.map((_, i) => i)
    return { table, at: all.length === width ? all : all.filter((i) => !table.columns[i].derived) }
  }
  /** Hands a whole statement to the engine. `start` is where it begins, and it hasn't been stepped over yet. */
  const carryOut = (start: number, otherwise: 'statement' | 'insert' | 'table') => {
    s.skip()
    if (!collector.apply(uncomment(text.slice(start, s.i)).replace(/\n\s*GO\s*$/i, ''))) collector.skipped(otherwise)
    tables = new Map(collector.tables.map((t) => [key(t.name), t]))
  }
  const constraints = (name: string, def: TableDef) => {
    collector.key(name, def.key)
    for (const columns of def.indexes) collector.index(name, columns)
    for (const l of def.links) if (l.columns.length === 1) collector.link(name, l.columns[0], l.toTable, l.toColumns[0] ?? null)
  }

  for (;;) {
    s.space()
    if (s.done) break
    if (s.text[s.i] === '\\') {
      s.line() // a command for psql, not SQL
      continue
    }
    const start = s.i
    const word = s.word()
    if (word === 'GO') continue
    if ((s.batches && ['SET', 'USE', 'PRINT'].includes(word)) || (word === 'SET' && s.peek() === 'IDENTITY_INSERT')) {
      s.line() // SQL Server doesn't need anything at the end of these, so the next statement is on the next line
      continue
    }
    if (word === 'UPDATE' || word === 'DELETE' || (word === 'TRUNCATE' && collector.tables.some((t) => t.rows.length))) {
      carryOut(start, 'statement')
      continue
    }
    if (word === 'DELIMITER') {
      // MySQL wraps functions and triggers like this. Go to where the delimiter is a semicolon again.
      const back = /^DELIMITER\s+;/gim
      back.lastIndex = s.i
      s.line()
      const end = back.exec(text)
      s.i = end ? end.index + end[0].length : text.length
    } else if (word === 'CREATE') {
      let kind = s.word()
      while (kind && !['TABLE', 'INDEX', 'VIEW', 'TRIGGER', 'FUNCTION', 'PROCEDURE', 'EVENT', 'TYPE', 'SEQUENCE', 'SCHEMA', 'DATABASE', 'EXTENSION'].includes(kind)) {
        s.space()
        if (s.text[s.i] === '=' || s.text[s.i] === '`' || s.text[s.i] === '@') s.i++ // DEFINER=`root`@`%`
        kind = s.word()
        if (!kind && s.text[s.i] !== '`' && s.text[s.i] !== '=' && s.text[s.i] !== '@') break
        kind ||= 'DEFINER'
      }
      if (kind === 'TABLE') {
        s.take('IF', 'NOT', 'EXISTS')
        const name = s.name()
        const def = s.table(name)
        if (def && !tables.has(key(name)) && !name.startsWith('sqlite_')) {
          tables.set(key(name), collector.table(name, def.columns.map((c) => ({ name: c.name, type: declared(c.type), derived: !!c.generated }))))
          constraints(name, def)
        } else if (!def && /^\s*(AS|SELECT|WITH)\b/i.test(text.slice(s.i, s.i + 40))) {
          carryOut(start, 'table') // CREATE TABLE … AS SELECT
          continue
        } else if (!def) collector.skipped('table')
        s.skip()
      } else if (kind === 'INDEX') {
        s.take('CONCURRENTLY')
        s.take('IF', 'NOT', 'EXISTS')
        if (s.peek() !== 'ON') s.name()
        if (s.take('ON')) {
          s.take('ONLY')
          const table = s.name()
          if (s.take('USING')) s.word()
          collector.index(table, s.names())
        }
        s.skip()
      } else {
        if (kind === 'VIEW') {
          s.take('IF', 'NOT', 'EXISTS')
          const name = s.name()
          const body = s.i
          s.over([';'])
          collector.view(name, `CREATE OR REPLACE VIEW "${name.replaceAll('"', '""')}" ${uncomment(text.slice(body, s.i))}`)
        }
        if (['TRIGGER', 'FUNCTION', 'PROCEDURE', 'EVENT'].includes(kind)) s.skipBody()
        else s.skip()
      }
    } else if (word === 'ALTER' && s.take('TABLE')) {
      s.take('IF', 'EXISTS')
      s.take('ONLY')
      const name = s.name()
      if (/^\s*(ADD\s+(COLUMN\s+)?(?!COLUMN|CONSTRAINT|PRIMARY|UNIQUE|KEY|INDEX|FOREIGN|CHECK|DEFAULT|FULLTEXT|SPATIAL)|DROP\s+COLUMN|RENAME)/i.test(text.slice(s.i, s.i + 60))) {
        carryOut(start, 'statement')
        continue
      }
      while (!s.done && s.text[s.i] !== ';') {
        s.take('WITH', 'CHECK') || s.take('WITH', 'NOCHECK')
        if (s.take('ADD')) {
          const def: TableDef = { name, columns: [], key: [], indexes: [], links: [], options: '' }
          if (s.constraint(def)) constraints(name, def)
        }
        s.over([',', ';'])
        if (!s.takeChar(',')) break
      }
      s.takeChar(';')
    } else if (word === 'INSERT' || word === 'REPLACE') {
      while (['OR', 'REPLACE', 'IGNORE', 'LOW_PRIORITY', 'DELAYED', 'HIGH_PRIORITY', 'INTO'].includes(s.peek())) s.word()
      const name = s.name()
      s.space()
      const columns = s.text[s.i] === '(' ? s.names() : []
      if (name.startsWith('sqlite_')) {
        s.skip() // SQLite's own notes, not data
        continue
      }
      if (s.take('OVERRIDING')) s.word(), s.word()
      if (!s.take('VALUES') && !s.take('VALUE')) {
        carryOut(start, 'insert') // INSERT … SELECT
        continue
      }
      let into: ReturnType<typeof target> | null = null
      do {
        if (!s.takeChar('(')) break
        const row: Value[] = []
        do {
          const value = s.value()
          if (value === undefined) collector.skipped('expression')
          row.push(value ?? null)
        } while (s.takeChar(','))
        s.takeChar(')')
        into ??= target(name, columns, row.length)
        collector.row(into.table, into.at, row)
      } while (s.takeChar(','))
      s.space()
      if (s.text[s.i] === ';') s.i++
      else if (!s.batches) s.skip() // ON CONFLICT, ON DUPLICATE KEY
    } else if (word === 'COPY') {
      const name = s.name()
      const columns = s.names()
      const options = s.i
      s.skip()
      const how = s.text.slice(options, s.i)
      if (!/FROM\s+stdin/i.test(how)) continue
      s.line()
      const end = s.text.startsWith('\\.', s.i) ? s.i : s.text.indexOf('\n\\.', s.i)
      if (end < 0) throw new OpenError(`This file stops in the middle of the data for ${name}, so it may be cut short.`)
      if (/\bcsv\b/i.test(how)) {
        const lines = splitCsv(s.text.slice(s.i, end))
        const { table, at } = target(name, columns, lines[0]?.length ?? 0)
        for (const line of lines) collector.row(table, at, line.map((v) => (v === '' ? null : v)))
      } else {
        const { table, at } = target(name, columns, s.text.slice(s.i, s.text.indexOf('\n', s.i)).split('\t').length)
        for (let from = s.i; from < end; ) {
          let to = s.text.indexOf('\n', from)
          if (to < 0 || to > end) to = end
          collector.row(table, at, s.text.slice(from, s.text[to - 1] === '\r' ? to - 1 : to).split('\t').map(uncopy))
          from = to + 1
        }
      }
      s.i = end
      if (s.text[s.i] === '\n') s.i++
      s.line()
    } else if (word) s.skip()
    else s.i++
  }
  // mysqldump writes its views at the end, in comments that only MySQL reads.
  if (s.escapes) for (const [, name, query] of text.matchAll(/\/\*!50001 VIEW (`(?:[^`]|``)+`) AS ([^]*?)\*\/;/g)) collector.view(name.slice(1, -1).replaceAll('``', '`'), `CREATE OR REPLACE VIEW ${name} AS ${query}`)
  return collector
}
