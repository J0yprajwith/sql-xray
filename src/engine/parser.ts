import { SqlError } from './ast.ts'
import { RESERVED, closest } from './names.ts'
import type { AggFn, BinOp, Body, Check, ColType, CommonTable, Expr, Frame, FrameEdge, JoinClause, Key, NewColumn, OrderItem, Query, Select, SelectItem, SetOperator, Statement, StoredType, Subquery, TableRef, Values } from './ast.ts'
import { call, caseWhen, dateType, intervalOf, isInterval, literal, missing, shift, today, translate, typeNamed, unit } from './dialect.ts'
import { unitOf } from './dates.ts'
import { mapChildren, show, some } from './expr.ts'
import { tokenize } from './lexer.ts'
import type { Token } from './lexer.ts'

/** Functions that work on a whole group of rows, and what each is called in here. */
const AGGREGATES: Record<string, AggFn | 'TOTAL'> = {
  COUNT: 'COUNT', SUM: 'SUM', AVG: 'AVG', MIN: 'MIN', MAX: 'MAX', TOTAL: 'TOTAL', ANY_VALUE: 'MIN',
  GROUP_CONCAT: 'GROUP_CONCAT', STRING_AGG: 'GROUP_CONCAT', LISTAGG: 'GROUP_CONCAT',
  BOOL_AND: 'MIN', EVERY: 'MIN', BOOL_OR: 'MAX', COUNT_IF: 'COUNT', COUNTIF: 'COUNT',
  STDDEV: 'STDDEV', STDDEV_SAMP: 'STDDEV', STDEV: 'STDDEV', STDDEV_POP: 'STDDEV_POP', STD: 'STDDEV_POP', STDEVP: 'STDDEV_POP',
  VARIANCE: 'VARIANCE', VAR_SAMP: 'VARIANCE', VAR: 'VARIANCE', VAR_POP: 'VAR_POP', VARP: 'VAR_POP',
  MEDIAN: 'MEDIAN', PERCENTILE_CONT: 'PERCENTILE',
}

/** How tightly each binary operator binds. Higher binds first. */
const PRECEDENCE: Record<string, number> = {
  OR: 1, AND: 2, /* NOT: 3 */
  '=': 4, '<>': 4, IS: 4, IN: 4, LIKE: 4, ILIKE: 4, REGEXP: 4, RLIKE: 4, '~': 4, '~*': 4, '!~': 4, '!~*': 4, '~~': 4, '~~*': 4, '!~~': 4, '!~~*': 4, BETWEEN: 4, NOT: 4, SIMILAR: 4, GLOB: 4, ISNULL: 4, NOTNULL: 4,
  '<': 5, '<=': 5, '>': 5, '>=': 5,
  '+': 6, '-': 6, '*': 7, '/': 7, '%': 7, DIV: 7, MOD: 7, COLLATE: 9, '||': 8,
}

/** Functions that mean nothing without OVER. */
const WINDOW_ONLY = new Set(['ROW_NUMBER', 'RANK', 'DENSE_RANK', 'NTILE', 'LAG', 'LEAD', 'FIRST_VALUE', 'LAST_VALUE', 'NTH_VALUE', 'PERCENT_RANK', 'CUME_DIST'])

/** Clauses that only some databases have, and what to write instead. */
const OTHERS_ONLY: [words: string, advice: string][] = [
  ['QUALIFY', "QUALIFY isn't supported. Put the query in FROM (…) and filter on the window function with WHERE outside it."],
  ['CROSS APPLY', "CROSS APPLY isn't supported. ROW_NUMBER() with a filter outside it can often do the same."],
  ['OUTER APPLY', "OUTER APPLY isn't supported. ROW_NUMBER() with a filter outside it can often do the same."],
  ['PIVOT', "PIVOT isn't supported. Write one SUM(CASE WHEN … THEN … END) for each column."],
  ['UNPIVOT', "UNPIVOT isn't supported. Combine one SELECT for each column with UNION ALL."],
  ['TABLESAMPLE', "TABLESAMPLE isn't supported, because each plan would read different rows."],
]

const STARTS = ['SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'EXPLAIN', 'TRUNCATE', 'SHOW', 'DESCRIBE']
/** The clauses of a SELECT, in the order they have to come. */
const CLAUSES = ['FROM', 'JOIN', 'WHERE', 'GROUP', 'HAVING', 'ORDER', 'LIMIT']

/** ROLLUP (a, b): by a and b, by a, and over everything. */
const rollup = (columns: Expr[]) => [...columns.map((_, i) => columns.slice(0, columns.length - i)), []]

/** One SELECT for each grouping, put together with UNION ALL. A column that isn't in a grouping is NULL there. */
function withSubtotals(select: Select, sets: Expr[][]): Select {
  const same = (a: Expr, b: Expr) => show(a).toLowerCase() === show(b).toLowerCase()
  const parts = sets.map((set): Select => {
    const gone = select.groupBy.filter((g) => !set.some((s) => same(s, g)))
    const without = (e: Expr): Expr => {
      if (e.kind === 'agg' || set.some((s) => same(s, e))) return e
      if (e.kind === 'func' && e.name === 'GROUPING') return literal(gone.some((g) => same(g, e.args[0])) ? 1 : 0, 'INTEGER')
      return gone.some((g) => same(g, e)) ? literal(null, 'NULL') : mapChildren(e, without)
    }
    const items = select.items.map((i) => (i.kind === 'star' ? i : { ...i, expr: without(i.expr), alias: i.alias ?? (i.expr.kind === 'col' ? i.expr.name : show(i.expr)) }))
    const totals = select.items.some((i) => i.kind === 'expr' && some(i.expr, (x) => x.kind === 'agg'))
    return { ...select, items, groupBy: set, having: select.having && without(select.having), distinct: select.distinct || (!set.length && !totals) }
  })
  const pos = 0
  const body = parts.slice(1).reduce<Body>((left, right) => ({ kind: 'compound', op: 'UNION ALL', left, right, pos }), parts[0])
  const query: Query = { with: [], body, orderBy: [], limit: null, offset: 0 }
  return { kind: 'select', distinct: false, items: [{ kind: 'star', pos }], from: { table: null, query, alias: '#totals', pos }, joins: [], where: null, groupBy: [], having: null }
}

const COMPARISONS = new Set(['=', '<>', '<', '<=', '>', '>='])

const UNTYPED: ColType = 'NULL' // the binder fills in the real type

export function parse(sql: string): Query {
  const statement = parseStatement(sql)
  if (statement.kind !== 'query') throw new SqlError('This changes data or tables, and only a SELECT can be used here.', 0)
  return statement.query
}

export function parseStatement(sql: string): Statement {
  return new Parser(sql).statement()
}

/** Cuts a script into its statements, with where each one starts. Statements that change nothing here are left out. */
export function splitStatements(sql: string): { sql: string; start: number }[] {
  const parts: { sql: string; start: number }[] = []
  let first: Token | null = null
  let words: string[] = []
  for (const t of tokenize(sql)) {
    if (t.type !== 'end' && !(t.type === 'op' && t.text === ';')) {
      first ??= t
      if (words.length < 2) words.push(t.text.toUpperCase())
      continue
    }
    if (first && !IGNORED.has(words[0]) && !(words[0] === 'START' && words[1] === 'TRANSACTION')) parts.push({ sql: sql.slice(first.pos, t.pos), start: first.pos })
    first = null
    words = []
  }
  return parts
}
/** Every change here is kept at once and there's one database, so these have nothing to do. */
const IGNORED = new Set(['BEGIN', 'COMMIT', 'USE', 'SET', 'ANALYZE', 'VACUUM'])

class Parser {
  sql: string
  tokens: Token[]
  i = 0
  constructor(sql: string) {
    this.sql = sql
    this.tokens = tokenize(sql)
  }

  // ── token helpers ────────────────────────────────────────────────
  get cur() {
    return this.tokens[this.i]
  }
  isWord(word: string, ahead = 0) {
    const t = this.tokens[Math.min(this.i + ahead, this.tokens.length - 1)]
    return t.type === 'word' && t.text.toUpperCase() === word
  }
  isOp(op: string) {
    return this.cur.type === 'op' && this.cur.text === op
  }
  takeWord(word: string) {
    if (!this.isWord(word)) return false
    this.i++
    return true
  }
  takeOp(op: string) {
    if (!this.isOp(op)) return false
    this.i++
    return true
  }
  fail(expected: string): never {
    const t = this.cur
    throw new SqlError(t.type === 'end' ? `The query ends early. Expected ${expected}.` : `Expected ${expected}, but found "${t.text}".`, t.pos)
  }
  expectWord(word: string) {
    if (!this.takeWord(word)) this.fail(word)
  }
  expectOp(op: string, why = `"${op}"`) {
    if (!this.takeOp(op)) this.fail(why)
  }
  name(what: string) {
    const t = this.cur
    if (t.type === 'quoted' || (t.type === 'word' && !RESERVED.has(t.text.toLowerCase()))) {
      this.i++
      return t
    }
    if (t.type === 'word') throw new SqlError(`Expected ${what}, but ${t.text} is a word SQL uses itself. If it is a name, put it in double quotes: "${t.text}".`, t.pos)
    return this.fail(what)
  }

  // ── statement ────────────────────────────────────────────────────
  statement(): Statement {
    while (this.takeOp(';'));
    if (this.cur.type === 'end') throw new SqlError('Write a query to get started.', 0)
    const statement = this.anyStatement()
    while (this.takeOp(';'));
    if (this.isWord('RETURNING')) throw new SqlError("RETURNING isn't supported. Run a SELECT afterwards to see the rows.", this.cur.pos)
    if (this.tokens[this.i].type !== 'end') this.leftover()
    return statement
  }

  /** Something follows a query that was already complete. Work out what's likely to be wrong. */
  leftover(): never {
    const t = this.cur
    const word = t.type === 'word' ? t.text.toUpperCase() : ''
    if (this.tokens[this.i - 1].text === ';') throw new SqlError('Only one query can be used here.', t.pos)
    if (CLAUSES.includes(word)) throw new SqlError(`${word} is in the wrong place. The order is SELECT, FROM, JOIN, WHERE, GROUP BY, HAVING, ORDER BY, LIMIT.`, t.pos)
    // `FORM customers` or `WEHRE x = 1`: a misspelled word passes for a name, so the trouble shows up one word later.
    if (t.type === 'op' && t.text === ')') throw new SqlError('This bracket closes nothing. Remove it, or add the "(" it belongs to.', t.pos)
    const before = this.tokens[this.i - 2]
    const named = before?.type === 'word' && ['FROM', 'JOIN', 'AS'].includes(before.text.toUpperCase()) // a table's own name isn't a misspelled word
    for (const suspect of named ? [t] : [t, this.tokens[this.i - 1]]) {
      const meant = suspect?.type === 'word' && suspect.text.length > 2 && !STARTS.includes(suspect.text.toUpperCase()) ? closest(suspect.text, CLAUSES) : null
      if (meant && suspect.text.toUpperCase() !== meant) throw new SqlError(`"${suspect.text}" isn't a word SQL knows here. Did you mean ${meant}?`, suspect.pos, meant)
    }
    return this.fail('the end of the query')
  }

  anyStatement(): Statement {
    const { pos } = this.cur
    if (this.takeWord('EXPLAIN')) { // showing the plan is what this whole page does
      this.takeWord('ANALYZE') || this.takeWord('VERBOSE') || (this.takeWord('QUERY') && this.takeWord('PLAN'))
      if (this.cur.type === 'end') this.fail('a query after EXPLAIN')
      return this.anyStatement()
    }
    if (this.isWord('WITH')) {
      const tables = this.withTables()
      if (this.isWord('INSERT')) { // WITH before INSERT, or after it: the same thing
        const insert = this.anyStatement() as Extract<Statement, { kind: 'insert' }>
        return { ...insert, source: { ...insert.source, with: [...tables, ...insert.source.with] } }
      }
      if (this.isWord('UPDATE') || this.isWord('DELETE')) throw new SqlError(`WITH can't be used with ${this.cur.text.toUpperCase()} here. Put the subquery inside WHERE instead.`, this.cur.pos)
      const query = this.query()
      return { kind: 'query', query: { ...query, with: [...tables, ...query.with] } }
    }
    if (this.startsQuery() || (this.isOp('(') && this.opensQuery())) return { kind: 'query', query: this.query() }
    if (this.takeWord('INSERT')) {
      if (this.isWord('OR') || this.isWord('IGNORE')) throw new SqlError("INSERT OR IGNORE and INSERT OR REPLACE aren't supported. Leave out rows that exist with WHERE NOT EXISTS (…).", this.cur.pos)
      this.expectWord('INTO')
      const table = this.tableName()
      let columns: { name: string; pos: number }[] | null = null
      if (this.takeOp('(')) {
        columns = []
        do {
          const c = this.name('a column name')
          columns.push({ name: c.text.toLowerCase(), pos: c.pos })
        } while (this.takeOp(','))
        this.expectOp(')')
      }
      if (!this.startsQuery()) this.fail('VALUES or SELECT')
      const source = this.query()
      if (this.isWord('ON')) throw new SqlError("ON CONFLICT and ON DUPLICATE KEY aren't supported. Run an UPDATE for the rows that exist, then INSERT the others.", this.cur.pos)
      return { kind: 'insert', table: table.text.toLowerCase(), columns, source, pos: table.pos }
    }
    if (this.takeWord('UPDATE')) {
      const table = this.tableName()
      const alias = this.alias() ?? table.text
      const joins = this.joins() // UPDATE orders o JOIN customers c ON … SET …, the way MySQL writes it
      this.expectWord('SET')
      const set: { column: string; value: Expr; pos: number }[] = []
      do {
        let column = this.name('a column name')
        if (this.takeOp('.')) column = this.name('a column name') // SET o.amount = …
        this.expectOp('=')
        set.push({ column: column.text.toLowerCase(), value: this.expr(), pos: column.pos })
      } while (this.takeOp(','))
      const target = { table: table.text.toLowerCase(), alias: alias.toLowerCase(), pos: table.pos }
      if (this.takeWord('FROM')) return { kind: 'update', set, ...this.others(target) }
      return { kind: 'update', set, ...target, joins, where: this.takeWord('WHERE') ? this.expr() : null }
    }
    if (this.takeWord('DELETE')) {
      this.takeWord('FROM')
      const table = this.tableName()
      const alias = this.alias() ?? table.text
      const target = { table: table.text.toLowerCase(), alias: alias.toLowerCase(), pos: table.pos }
      // DELETE FROM orders USING customers, or DELETE o FROM orders o JOIN customers c ON …
      if (this.takeWord('USING') || this.takeWord('FROM')) return { kind: 'delete', ...this.others(target) }
      return { kind: 'delete', ...target, joins: this.joins(), where: this.takeWord('WHERE') ? this.expr() : null }
    }
    if (this.takeWord('CREATE')) return this.create()
    if (this.takeWord('TRUNCATE')) {
      this.takeWord('TABLE')
      const table = this.tableName()
      return { kind: 'delete', table: table.text.toLowerCase(), alias: table.text.toLowerCase(), joins: [], where: null, pos: table.pos }
    }
    if (this.takeWord('CREATE')) return this.create()
    if (this.takeWord('ALTER')) return this.alterTable()
    if (this.takeWord('DROP')) {
      const what = this.takeWord('INDEX') ? 'Index' : this.takeWord('VIEW') ? 'View' : (this.expectWord('TABLE'), 'Table')
      const ifExists = this.ifExists()
      const name = this.tableName()
      const lower = name.text.toLowerCase()
      this.takeWord('CASCADE') || this.takeWord('RESTRICT')
      if (what === 'Table') return { kind: 'dropTable', table: lower, ifExists, pos: name.pos }
      if (what === 'Index' && this.takeWord('ON')) this.tableName() // MySQL says which table it's on
      return { kind: `drop${what}`, name: lower, ifExists, pos: name.pos }
    }
    if (this.isWord('SHOW') || this.isWord('DESCRIBE') || this.isWord('DESC')) {
      const show = this.isWord('SHOW')
      this.i++
      if (show && !this.isWord('TABLES') && !this.isWord('COLUMNS')) this.fail('TABLES after SHOW')
      if (this.takeWord('TABLES')) return { kind: 'describe', table: null, pos }
      if (this.takeWord('COLUMNS')) this.takeWord('FROM') || this.expectWord('IN')
      this.takeWord('TABLE')
      const table = this.tableName()
      return { kind: 'describe', table: table.text.toLowerCase(), pos: table.pos }
    }
    const word = this.cur.text.toUpperCase()
    if (word === 'ROLLBACK') throw new SqlError("There are no transactions here, so ROLLBACK has nothing to go back to. The button under Tables undoes every change to the data.", pos)
    if (word === 'MERGE' || word === 'REPLACE') throw new SqlError(`${word} isn't supported. Run an UPDATE for the rows that exist, then INSERT the others.`, pos)
    if (['CALL', 'EXEC', 'EXECUTE', 'DECLARE', 'DELIMITER', 'DO', 'GRANT', 'REVOKE', 'PRAGMA'].includes(word)) throw new SqlError(`${word} isn't supported. This runs queries and changes to tables, not procedures or settings.`, pos)
    const like = this.cur.type === 'word' ? closest(this.cur.text, STARTS) : null
    throw new SqlError(`A query starts with SELECT, WITH, INSERT, UPDATE, DELETE, CREATE, ALTER or DROP, and this one starts with "${this.cur.text}".${like ? ` Did you mean ${like}?` : ''}`, pos, like)
  }

  create(): Statement {
    const replace = this.takeWord('OR') && (this.expectWord('REPLACE'), true)
    this.takeWord('TEMPORARY') || this.takeWord('TEMP')
    if (this.takeWord('VIEW')) return this.createView(replace)
    const unique = this.takeWord('UNIQUE')
    this.takeWord('CLUSTERED') || this.takeWord('NONCLUSTERED')
    if (unique || this.isWord('INDEX')) return this.createIndex(unique)
    this.takeWord('MATERIALIZED') && this.takeWord('VIEW') || this.expectWord('TABLE') // a stored view is a table here
    const ifNotExists = this.ifExists(true)
    const table = this.tableName()
    const base = { kind: 'createTable' as const, table: table.text.toLowerCase(), ifNotExists, pos: table.pos }
    const keys: Key[] = []
    const checks: Check[] = []
    if (this.takeWord('AS') || this.startsQuery()) return { ...base, columns: null, keys, checks, source: this.query() }
    this.expectOp('(', '"(" and the columns')
    const columns: NewColumn[] = []
    do {
      if (this.tableRule(keys, checks)) continue
      const { pos } = this.cur
      const column = this.newColumn(keys, checks)
      if (columns.some((c) => c.name === column.name)) throw new SqlError(`There are two columns called ${column.name}.`, pos)
      columns.push(column)
    } while (this.takeOp(','))
    this.expectOp(')', '"," or ")"')
    // ENGINE=InnoDB and other settings after the bracket change nothing here.
    while (this.cur.type !== 'end' && !this.isOp(';')) this.i++
    if (!columns.length) throw new SqlError('A table needs at least one column.', table.pos)
    const stray = keys.flatMap((k) => k.columns).find((name) => !columns.some((c) => c.name === name))
    if (stray) throw new SqlError(`${base.table} has no column called ${stray}.`, table.pos)
    if (keys.filter((k) => k.primary).length > 1) throw new SqlError('A table can only have one PRIMARY KEY. To use two columns together, write PRIMARY KEY (a, b) at the end.', table.pos)
    return { ...base, columns, keys, checks, source: null }
  }

  /**
   * The rest of UPDATE … FROM or DELETE … USING. In SQL Server and MySQL the table being changed can be in that list too,
   * and the name before it is then its alias.
   */
  others(target: { table: string; alias: string; pos: number }): { table: string; alias: string; pos: number; joins: JoinClause[]; where: Expr | null } {
    const { from, joins } = this.from()
    let all: JoinClause[] = [{ type: 'inner', ref: from, on: null, using: null }, ...joins]
    const where = this.takeWord('WHERE') ? this.expr() : null
    const itself = all.findIndex((j) => j.ref.table !== null && (j.ref.alias === target.alias || j.ref.table === target.table))
    if (itself < 0) return { ...target, joins: all, where }
    if (all.some((j) => j.type !== 'inner' || j.using)) throw new SqlError('Only JOIN … ON works here. Move the other kinds of join into a subquery.', target.pos)
    // Every condition moves to WHERE, so it doesn't matter which table comes first.
    const { ref } = all[itself]
    const conditions = [...all.flatMap((j) => (j.on ? [j.on] : [])), ...(where ? [where] : [])]
    all = all.filter((_, i) => i !== itself).map((j) => ({ ...j, on: null }))
    return { table: ref.table!, alias: ref.alias, pos: ref.pos, joins: all, where: conditions.reduce<Expr | null>((left, right) => (left ? { kind: 'bin', op: 'AND', left, right, type: UNTYPED } : right), null) }
  }

  /** IF EXISTS, or IF NOT EXISTS */
  ifExists(not = false): boolean {
    if (!this.takeWord('IF')) return false
    if (not) this.expectWord('NOT')
    this.expectWord('EXISTS')
    return true
  }

  createView(replace: boolean): Statement {
    this.ifExists(true)
    const name = this.tableName()
    const columns = this.isOp('(') ? this.columnList() : null
    this.expectWord('AS')
    if (!this.startsQuery()) this.fail('a SELECT')
    const query = this.query()
    if (this.takeWord('WITH')) while (this.cur.type !== 'end' && !this.isOp(';')) this.i++ // WITH NO DATA and WITH CHECK OPTION don't matter here
    return { kind: 'createView', view: { name: name.text.toLowerCase(), columns, query }, replace, pos: name.pos }
  }

  createIndex(unique: boolean): Statement {
    this.expectWord('INDEX')
    this.takeWord('CONCURRENTLY')
    this.ifExists(true)
    if (!this.isWord('ON')) this.tableName() // indexes are named after their column, whatever is asked for
    this.expectWord('ON')
    const table = this.tableName()
    if (this.takeWord('USING')) this.name('a kind of index') // every index is a B+ tree
    this.expectOp('(', '"(" and a column')
    const column = this.name('a column name')
    if (this.isOp('(')) throw new SqlError('An index on a calculation isn\'t supported. Name a column.', column.pos)
    this.takeWord('ASC') || this.takeWord('DESC')
    const more: string[] = []
    while (this.takeOp(',')) {
      more.push(this.name('a column name').text.toLowerCase())
      this.takeWord('ASC') || this.takeWord('DESC')
    }
    if (more.length && unique) throw new SqlError('A UNIQUE index covers one column here. Write UNIQUE (a, b) in CREATE TABLE instead.', column.pos)
    this.expectOp(')')
    if (this.isWord('WHERE')) throw new SqlError("An index on part of a table isn't supported. Leave out WHERE.", this.cur.pos)
    return { kind: 'createIndex', table: table.text.toLowerCase(), column: column.text.toLowerCase(), unique, ignored: more, pos: table.pos, columnPos: column.pos }
  }

  columnList(): string[] {
    const columns: string[] = []
    this.expectOp('(', '"(" and a list of columns')
    do {
      columns.push(this.name('a column name').text.toLowerCase())
      this.takeWord('ASC') || this.takeWord('DESC')
    } while (this.takeOp(','))
    this.expectOp(')')
    return columns
  }

  /** PRIMARY KEY (a, b), UNIQUE (a), CHECK (…), FOREIGN KEY … or KEY … on a line of its own. False when a column comes next. */
  tableRule(keys: Key[], checks: Check[]): boolean {
    const start = this.i
    if (this.takeWord('CONSTRAINT')) this.name('a name for this constraint')
    if (this.takeWord('PRIMARY')) {
      this.expectWord('KEY')
      this.takeWord('CLUSTERED') || this.takeWord('NONCLUSTERED')
      keys.push({ columns: this.columnList(), primary: true })
    } else if (this.isWord('UNIQUE')) {
      this.i++
      this.takeWord('KEY') || this.takeWord('INDEX')
      if (!this.isOp('(')) this.name('a list of columns')
      keys.push({ columns: this.columnList(), primary: false })
    } else if (this.isWord('CHECK') && this.tokens[this.i + 1].text === '(') checks.push(this.check())
    else if (this.takeWord('FOREIGN')) {
      this.expectWord('KEY')
      if (!this.isOp('(')) this.name('a list of columns')
      this.columnList()
      this.references()
    } else if ((this.isWord('KEY') || this.isWord('INDEX')) && ((this.tokens[this.i + 1].text === '(') || this.tokens[this.i + 2].text === '(') && !typeNamed(this.tokens[this.i + 1].text)) {
      this.i++
      if (!this.isOp('(')) this.name('a list of columns')
      this.columnList()
    } else {
      this.i = start
      return false
    }
    return true
  }

  /** REFERENCES other (id) ON DELETE CASCADE. It's read and then left alone, because nothing checks links between tables here. */
  references() {
    this.expectWord('REFERENCES')
    this.tableName()
    if (this.isOp('(')) this.columnList()
    while (this.takeWord('ON')) {
      if (!this.takeWord('DELETE')) this.expectWord('UPDATE')
      if (!this.takeWord('CASCADE') && !this.takeWord('RESTRICT')) {
        if (this.takeWord('SET')) this.takeWord('NULL') || this.expectWord('DEFAULT')
        else this.expectWord('NO'), this.expectWord('ACTION')
      }
    }
    this.takeWord('NOT')
    if (this.takeWord('DEFERRABLE') && this.takeWord('INITIALLY')) this.i++
  }

  check(): Check {
    this.expectWord('CHECK')
    this.expectOp('(', '"(" and a condition')
    const start = this.cur.pos
    const expr = this.expr()
    const text = this.sql.slice(start, this.cur.pos).trim()
    this.expectOp(')')
    return { expr, text }
  }

  /** A column of a new table: its name, its type and the rules after it. */
  newColumn(keys: Key[], checks: Check[]): NewColumn {
    const name = this.name('a column name').text.toLowerCase()
    const auto = /^(small|big)?serial$/i.test(this.cur.text)
    const column: NewColumn = { name, type: this.typeName().type, ...(auto && { auto }) }
    for (;;) {
      if (this.takeWord('CONSTRAINT')) this.name('a name for this constraint')
      if (this.takeWord('PRIMARY')) {
        this.expectWord('KEY')
        this.takeWord('ASC') || this.takeWord('DESC')
        keys.push({ columns: [name], primary: true })
      } else if (this.takeWord('UNIQUE')) {
        this.takeWord('KEY')
        keys.push({ columns: [name], primary: false })
      } else if (this.isWord('NOT') && this.isWord('NULL', 1)) {
        this.i += 2
        column.notNull = true
      } else if (this.takeWord('NULL')) continue
      else if (this.takeWord('DEFAULT')) column.default = this.prefix()
      else if (this.takeWord('AUTO_INCREMENT') || this.takeWord('AUTOINCREMENT')) column.auto = true
      else if (this.takeWord('IDENTITY')) {
        if (this.takeOp('(')) this.wholeNumber('IDENTITY'), this.expectOp(','), this.wholeNumber('IDENTITY'), this.expectOp(')')
        column.auto = true
      } else if (this.takeWord('GENERATED')) {
        this.takeWord('ALWAYS') || (this.expectWord('BY'), this.expectWord('DEFAULT'))
        this.expectWord('AS')
        if (!this.takeWord('IDENTITY')) throw new SqlError("Columns that are worked out from others aren't supported. Work the value out in SELECT.", this.cur.pos)
        column.auto = true
      } else if (this.isWord('CHECK')) checks.push(this.check())
      else if (this.isWord('REFERENCES')) this.references()
      else if (this.takeWord('COLLATE') || this.takeWord('COMMENT')) this.i++
      else return column
    }
  }

  alterTable(): Statement {
    this.expectWord('TABLE')
    this.ifExists()
    this.takeWord('ONLY')
    const table = this.tableName()
    const base = { kind: 'alterTable' as const, table: table.text.toLowerCase(), pos: table.pos }
    const { pos } = this.cur
    if (this.takeWord('ADD')) {
      const keys: Key[] = []
      if (this.tableRule(keys, [])) {
        if (!keys.length) throw new SqlError('This kind of rule can only be given when the table is made.', pos)
        return { ...base, change: { type: 'addKey', key: keys[0] } }
      }
      this.takeWord('COLUMN')
      this.ifExists(true)
      const checks: Check[] = []
      const column = this.newColumn(keys, checks)
      return { ...base, change: { type: 'add', column, keys, checks } }
    }
    if (this.takeWord('DROP')) {
      if (this.isWord('CONSTRAINT') || this.isWord('PRIMARY')) throw new SqlError("Dropping a rule isn't supported. Make a new table with CREATE TABLE … AS instead.", pos)
      this.takeWord('COLUMN')
      this.ifExists()
      const column = this.name('a column name')
      this.takeWord('CASCADE') || this.takeWord('RESTRICT')
      return { ...base, change: { type: 'drop', column: column.text.toLowerCase(), pos: column.pos } }
    }
    if (this.takeWord('RENAME')) {
      if (this.takeWord('TO')) return { ...base, change: { type: 'rename', to: this.name('a new name').text.toLowerCase() } }
      this.takeWord('COLUMN')
      const column = this.name('a column name')
      this.expectWord('TO')
      return { ...base, change: { type: 'renameColumn', column: column.text.toLowerCase(), to: this.name('a new name').text.toLowerCase(), pos: column.pos } }
    }
    throw new SqlError(`ALTER TABLE can ADD, DROP and RENAME columns here${this.cur.text ? `, not ${this.cur.text.toUpperCase()}` : ''}.`, pos)
  }

  /** A type as any database writes it, such as VARCHAR(50), DOUBLE PRECISION or TIMESTAMP WITH TIME ZONE. */
  typeName(): { type: StoredType; scale: number | null } {
    const t = this.cur
    const type = t.type === 'word' || t.type === 'quoted' ? typeNamed(t.text) : undefined
    if (!type) this.fail('a type such as INTEGER, REAL or TEXT')
    this.i++
    this.takeWord('PRECISION') || this.takeWord('VARYING') || this.takeWord('UNSIGNED') || this.takeWord('INTEGER')
    let scale: number | null = null
    if (this.takeOp('(')) {
      // Lengths are allowed and ignored, as in SQLite.
      do {
        if (this.cur.type !== 'int' && this.cur.type !== 'string' && !this.isWord('MAX')) this.fail('a length')
        scale = this.cur.type === 'int' && this.tokens[this.i - 1].text === ',' ? Number(this.cur.text) : null
        this.i++
      } while (this.takeOp(','))
      this.expectOp(')')
      this.takeWord('UNSIGNED')
    }
    if ((this.isWord('WITH') || this.isWord('WITHOUT')) && this.isWord('TIME', 1)) this.i += 3 // [WITH] TIME ZONE
    if (this.isOp('[')) this.fail('a type without []')
    return { type, scale: type === 'REAL' ? scale : null }
  }

  startsQuery() {
    return this.isWord('SELECT') || this.isWord('WITH') || this.isWord('VALUES')
  }
  /** Whether the bracket at `at` holds a query: (SELECT …), or ((SELECT …) UNION (SELECT …)) but not ((SELECT …) AS a JOIN b …). */
  opensQuery(at = this.i): boolean {
    const is = (i: number, text: string) => this.tokens[i]?.type === 'op' && this.tokens[i].text === text
    if (!is(at, '(')) return false
    if (!is(at + 1, '(')) return this.tokens[at + 1].type === 'word' && ['SELECT', 'WITH', 'VALUES'].includes(this.tokens[at + 1].text.toUpperCase())
    let depth = 0
    let end = at + 1
    do depth += is(end, '(') ? 1 : is(end, ')') ? -1 : 0
    while (depth > 0 && ++end < this.tokens.length)
    const after = this.tokens[end + 1]
    return this.opensQuery(at + 1) && (is(end + 1, ')') || ['UNION', 'INTERSECT', 'EXCEPT', 'ORDER', 'LIMIT'].includes(after?.text.toUpperCase()))
  }

  withTables(): CommonTable[] {
    const tables: CommonTable[] = []
    if (this.takeWord('WITH')) {
      const recursive = this.takeWord('RECURSIVE')
      do {
        const name = this.name('a name for this table')
        let columns: string[] | null = null
        if (this.takeOp('(')) {
          columns = []
          do columns.push(this.name('a column name').text)
          while (this.takeOp(','))
          this.expectOp(')')
        }
        this.expectWord('AS')
        if (this.isWord('MATERIALIZED', this.isWord('NOT') ? 1 : 0)) this.i += this.isWord('NOT') ? 2 : 1 // a hint that changes nothing here
        this.expectOp('(', '"(" and a SELECT')
        const query = this.query()
        this.expectOp(')', '")" to close this subquery')
        tables.push({ name: name.text.toLowerCase(), columns, query, recursive, pos: name.pos })
      } while (this.takeOp(','))
    }
    return tables
  }

  query(): Query {
    const tables = this.withTables()

    const outerWindows = this.windows
    this.windows = { waiting: [], known: new Map() }
    this.top = null
    let body: Body = this.core()
    let limit: number | null = this.top
    this.top = null
    for (;;) {
      const { pos } = this.cur
      let op: SetOperator
      if (this.takeWord('UNION')) op = this.takeWord('ALL') ? 'UNION ALL' : 'UNION'
      else if (this.takeWord('INTERSECT')) op = 'INTERSECT'
      else if (this.takeWord('EXCEPT') || this.takeWord('MINUS')) op = 'EXCEPT'
      else break
      if (op !== 'UNION' && op !== 'UNION ALL' && this.isWord('ALL')) throw new SqlError(`${op} ALL isn't supported. ${op} drops repeated rows.`, this.cur.pos)
      this.takeWord('DISTINCT')
      body = { kind: 'compound', op, left: body, right: this.core(), pos }
      if (limit !== null || this.top !== null) throw new SqlError(`TOP can't be used with ${op}. Put LIMIT at the very end instead.`, pos)
    }

    const orderBy = this.takeWord('ORDER') ? this.orderBy() : []
    this.nameWindows()
    this.windows = outerWindows
    let offset = 0
    for (;;) {
      if (this.takeWord('LIMIT')) {
        limit = this.takeWord('ALL') ? null : this.wholeNumber('LIMIT')
        if (limit !== null && this.takeOp(',')) [offset, limit] = [limit, this.wholeNumber('the comma')] // LIMIT 10, 5 skips 10 and takes 5
      } else if (this.takeWord('OFFSET')) {
        offset = this.wholeNumber('OFFSET')
        this.takeWord('ROWS') || this.takeWord('ROW')
      } else if (this.takeWord('FETCH')) { // FETCH FIRST 5 ROWS ONLY
        if (!this.takeWord('FIRST')) this.expectWord('NEXT')
        limit = this.cur.type === 'int' ? this.wholeNumber('FETCH') : 1
        if (!this.takeWord('ROWS')) this.expectWord('ROW')
        this.expectWord('ONLY')
      } else break
    }
    if (offset && limit === null) limit = Number.MAX_SAFE_INTEGER // every row after the ones it skips
    if (this.isWord('UNION') || this.isWord('INTERSECT') || this.isWord('EXCEPT')) {
      throw new SqlError(`ORDER BY and LIMIT go at the very end, after the last SELECT that ${this.cur.text.toUpperCase()} combines.`, this.cur.pos)
    }
    return { with: tables, body, orderBy, limit, offset }
  }

  orderBy(): OrderItem[] {
    this.expectWord('BY')
    const items: OrderItem[] = []
    do {
      const expr = this.expr()
      const desc = this.takeWord('DESC')
      if (!desc) this.takeWord('ASC')
      const item: OrderItem = { expr, desc }
      if (this.takeWord('NULLS')) {
        item.nulls = this.takeWord('LAST') ? 'last' : 'first'
        if (item.nulls === 'first') this.expectWord('FIRST')
      }
      items.push(item)
    } while (this.takeOp(','))
    return items
  }

  /** The number after TOP in the SELECT that was read last. */
  top: number | null = null

  /** Named windows can be used before they're defined, so uses wait here until the WINDOW clause has been read. */
  windows: { waiting: { name: Token; expr: Extract<Expr, { kind: 'win' }> }[]; known: Map<string, Extract<Expr, { kind: 'win' }>> } = { waiting: [], known: new Map() }

  nameWindows() {
    for (const { name, expr } of this.windows.waiting) {
      const window = this.windows.known.get(name.text.toLowerCase())
      if (!window) throw new SqlError(`There's no window called ${name.text}. Define it with WINDOW ${name.text} AS (…).`, name.pos)
      Object.assign(expr, { partition: window.partition, order: window.order, frame: window.frame })
    }
    this.windows.waiting = []
  }

  core(): Select | Values {
    const { pos } = this.cur
    if (this.isOp('(') && this.opensQuery()) { // (SELECT … LIMIT 5) UNION ALL (SELECT …)
      this.i++
      const query = this.query()
      this.expectOp(')', '")" to close this query')
      this.top = null
      if (query.body.kind !== 'compound' && !query.with.length && !query.orderBy.length && query.limit === null) return query.body
      const from: TableRef = { table: null, query, alias: '#query', pos }
      return { kind: 'select', distinct: false, items: [{ kind: 'star', pos }], from, joins: [], where: null, groupBy: [], having: null }
    }
    if (!this.takeWord('VALUES')) return this.select()
    const rows: Expr[][] = []
    do {
      this.expectOp('(', '"(" and a row of values')
      const row: Expr[] = []
      do row.push(this.expr())
      while (this.takeOp(','))
      this.expectOp(')')
      if (rows.length && row.length !== rows[0].length) throw new SqlError(`Every row of VALUES needs the same number of values. The first has ${rows[0].length}, and this one has ${row.length}.`, pos)
      rows.push(row)
    } while (this.takeOp(','))
    return { kind: 'values', rows, pos }
  }

  select(): Select {
    this.expectWord('SELECT')
    const distinct = this.takeWord('DISTINCT')
    if (!distinct) this.takeWord('ALL')
    if (distinct && this.isWord('ON') && this.tokens[this.i + 1].text === '(') {
      throw new SqlError("DISTINCT ON isn't supported. Number the rows with ROW_NUMBER() OVER (PARTITION BY … ORDER BY …) in a subquery, and keep number 1.", this.cur.pos)
    }
    if (this.isWord('TOP') && (this.tokens[this.i + 1].type === 'int' || (this.tokens[this.i + 1].text === '(' && this.tokens[this.i + 2].type === 'int'))) {
      this.i++
      const inside = this.takeOp('(')
      this.top = this.wholeNumber('TOP')
      if (inside) this.expectOp(')')
      if (this.isWord('PERCENT') || (this.isWord('WITH') && this.isWord('TIES', 1))) throw new SqlError("TOP with PERCENT or WITH TIES isn't supported. Write how many rows you want.", this.cur.pos)
    }
    const items: SelectItem[] = []
    do {
      if (items.length && this.isWord('FROM')) throw new SqlError("There's a comma too many before FROM. Remove it, or add another column.", this.tokens[this.i - 1].pos, '')
      items.push(this.selectItem())
    } while (this.takeOp(','))

    if (this.isWord('INTO')) throw new SqlError("SELECT … INTO isn't supported. Write CREATE TABLE name AS SELECT … instead.", this.cur.pos)
    if (!this.isWord('FROM') && !this.endsSelect()) this.missingComma()
    const nothing = this.isWord('FROM') && this.isWord('DUAL', 1) // Oracle's way to say there's no table
    if (nothing) this.i += 2
    const { from, joins } = this.takeWord('FROM') ? this.from() : { from: null, joins: [] }
    const where = this.takeWord('WHERE') ? this.expr() : null
    const groupBy: Expr[] = []
    let sets: Expr[][] | null = null
    if (this.takeWord('GROUP')) {
      this.expectWord('BY')
      sets = this.groupings(groupBy)
    }
    const having = this.takeWord('HAVING') ? this.expr() : null
    if (this.takeWord('WINDOW')) {
      do {
        const name = this.name('a name for the window')
        this.expectWord('AS')
        this.windows.known.set(name.text.toLowerCase(), this.window('', [], name.pos) as Extract<Expr, { kind: 'win' }>)
      } while (this.takeOp(','))
    }
    const select: Select = { kind: 'select', distinct, items, from, joins, where, groupBy, having }
    return sets ? withSubtotals(select, sets) : select
  }

  /**
   * The list after GROUP BY. ROLLUP (a, b) also adds up over b, and then over everything. CUBE does it for every combination,
   * and GROUPING SETS says which. Returns the groupings, or null for an ordinary GROUP BY.
   */
  groupings(groupBy: Expr[]): Expr[][] | null {
    let sets: Expr[][] = [[]]
    let special = false
    /** Everything in `more` together with everything so far. */
    const combine = (more: Expr[][]) => (sets = sets.flatMap((s) => more.map((m) => [...s, ...m])))
    const list = (): Expr[] => {
      const out: Expr[] = []
      this.expectOp('(', '"(" and columns')
      if (this.takeOp(')')) return out
      do out.push(this.expr())
      while (this.takeOp(','))
      this.expectOp(')')
      return out
    }
    do {
      const kind = this.isWord('ROLLUP') || this.isWord('CUBE') ? this.cur.text.toUpperCase() : this.isWord('GROUPING') && this.isWord('SETS', 1) ? 'SETS' : null
      if (kind && this.tokens[this.i + (kind === 'SETS' ? 2 : 1)].text === '(') {
        special = true
        this.i += kind === 'SETS' ? 2 : 1
        if (kind === 'SETS') {
          this.expectOp('(')
          const more: Expr[][] = []
          do more.push(this.isOp('(') ? list() : [this.expr()])
          while (this.takeOp(','))
          this.expectOp(')')
          combine(more)
          groupBy.push(...more.flat())
        } else {
          const columns = list()
          if (columns.length > 6) this.fail('six columns at most here')
          combine(kind === 'ROLLUP' ? rollup(columns) : [...Array(2 ** columns.length).keys()].map((bits) => columns.filter((_, i) => !(bits & (1 << i)))))
          groupBy.push(...columns)
        }
      } else {
        const e = this.expr()
        groupBy.push(e)
        combine([[e]])
      }
    } while (this.takeOp(','))
    if (this.isWord('WITH') && this.isWord('ROLLUP', 1)) { // the way MySQL writes it
      this.i += 2
      return rollup(groupBy)
    }
    return special ? sets : null
  }

  /** The SELECT list goes on without a comma: SELECT city COUNT(*). */
  missingComma(): never {
    const t = this.cur
    const before = this.tokens[this.i - 1]
    if (t.type === 'op' && t.text !== '(' && t.text !== '.') this.fail('a comma or FROM')
    const next = t.text === '(' ? before : t
    throw new SqlError(`Expected a comma or FROM before "${next.text}". Columns are separated by commas.`, next.pos)
  }

  /** Whether the SELECT list can end here. */
  endsSelect() {
    const t = this.cur
    if (t.type === 'end' || (t.type === 'op' && (t.text === ')' || t.text === ';'))) return true
    // Anything that might be a misspelled clause is left for `leftover` to explain.
    return t.type === 'word' && (RESERVED.has(t.text.toLowerCase()) || t.text.toUpperCase() === 'FETCH' || !!closest(t.text, CLAUSES) || !!closest(this.tokens[this.i - 1].text, CLAUSES))
  }

  /** The tables after FROM. Brackets around the first joins, as in FROM ((a JOIN b ON …) JOIN c ON …), don't change what they mean. */
  from(): { from: TableRef; joins: JoinClause[] } {
    if (!this.isOp('(') || this.opensQuery()) return { from: this.tableRef(), joins: this.joins() }
    this.i++
    const inside = this.from()
    this.expectOp(')', '")" to close this bracket')
    return { from: inside.from, joins: [...inside.joins, ...this.joins()] }
  }

  joins(): JoinClause[] {
    const joins: JoinClause[] = []
    for (;;) {
      if (this.takeOp(',')) {
        joins.push({ type: 'inner', ref: this.tableRef(), on: null, using: null })
        continue
      }
      let type: JoinClause['type'] = 'inner'
      let needsOn = true
      const natural = this.takeWord('NATURAL')
      const side = (['LEFT', 'RIGHT', 'FULL'] as const).find((word) => this.takeWord(word))
      if (side) {
        type = side.toLowerCase() as JoinClause['type']
        this.takeWord('OUTER')
        this.expectWord('JOIN')
      } else if (this.takeWord('INNER')) {
        this.expectWord('JOIN')
      } else if (this.isWord('APPLY', 1) && (this.isWord('CROSS') || this.isWord('OUTER'))) {
        throw new SqlError("APPLY isn't supported. ROW_NUMBER() with a filter outside it can often do the same.", this.cur.pos)
      } else if (this.takeWord('CROSS')) {
        this.expectWord('JOIN')
        needsOn = false
      } else if (!this.takeWord('JOIN')) return joins
      const ref = this.tableRef()
      let on: Expr | null = null
      let using: JoinClause['using'] = natural ? 'natural' : null
      if (needsOn && !natural) {
        if (this.takeWord('USING')) {
          using = []
          this.expectOp('(', '"(" and the shared columns')
          do using.push(this.name('a column name').text.toLowerCase())
          while (this.takeOp(','))
          this.expectOp(')')
        } else {
          if (!this.takeWord('ON')) this.fail(`ON, to say how ${ref.alias} joins`)
          on = this.expr()
        }
      }
      joins.push({ type, ref, on, using })
    }
  }

  wholeNumber(what: string) {
    if (this.cur.type !== 'int') this.fail(`a whole number after ${what}`)
    return Number(this.tokens[this.i++].text)
  }

  selectItem(): SelectItem {
    const start = this.cur
    if (this.takeOp('*')) return { kind: 'star', pos: start.pos }
    const [a, dot, star] = this.tokens.slice(this.i, this.i + 3)
    if ((a.type === 'word' || a.type === 'quoted') && dot?.text === '.' && dot.type === 'op' && star?.text === '*' && star.type === 'op') {
      this.i += 3
      return { kind: 'star', table: a.text.toLowerCase(), pos: a.pos }
    }
    const expr = this.expr()
    const alias = this.alias()
    return alias ? { kind: 'expr', expr, alias } : { kind: 'expr', expr }
  }

  /** A table, with or without the schema it's in: public.orders, dbo.orders. There's only one schema here. */
  tableName(): Token {
    let t = this.name('a table name')
    while (this.isOp('.')) {
      this.i++
      t = this.name('a table name')
    }
    return t
  }

  alias(): string | undefined {
    if (this.takeWord('AS')) {
      if (this.cur.type === 'string') return this.tokens[this.i++].text // AS 'Total sales'
      if (this.cur.type === 'word' && /^(desc|asc|by|left|right|full|like|case|end|set|values|filter|window|all|over|exists)$/i.test(this.cur.text)) return this.tokens[this.i++].text
      return this.name('a name after AS').text
    }
    const t = this.cur
    if (this.isWord('FETCH') && (this.isWord('FIRST', 1) || this.isWord('NEXT', 1))) return undefined
    if (this.isWord('MINUS') && (this.isWord('SELECT', 1) || this.tokens[this.i + 1].text === '(')) return undefined
    const other = t.type === 'word' && OTHERS_ONLY.find(([words]) => words.split(' ').every((w, i) => this.isWord(w, i)))
    if (other) throw new SqlError(other[1], t.pos)
    if (t.type === 'quoted' || (t.type === 'word' && !RESERVED.has(t.text.toLowerCase()))) {
      this.i++
      return t.text
    }
    return undefined
  }

  tableRef(): TableRef {
    const { pos } = this.cur
    if (this.takeOp('(')) {
      if (!this.startsQuery() && !this.opensQuery()) this.fail(this.cur.type === 'word' ? 'a SELECT inside these brackets. Brackets around a join only work at the start of FROM' : 'a SELECT inside these brackets')
      const query = this.query()
      this.expectOp(')', '")" to close this subquery')
      const alias = this.alias()
      let columns: string[] | undefined
      if (this.takeOp('(')) {
        columns = []
        do columns.push(this.name('a column name').text.toLowerCase())
        while (this.takeOp(','))
        this.expectOp(')')
      }
      return { table: null, query, alias: alias?.toLowerCase() ?? `#query${pos}`, pos, columns }
    }
    if (this.isWord('LATERAL')) throw new SqlError("LATERAL isn't supported. A subquery in SELECT, or ROW_NUMBER() with a filter outside it, can often do the same.", pos)
    const t = this.tableName()
    if (this.isOp('(')) throw new SqlError(missing(t.text.toUpperCase()) ?? `${t.text} is used like a function here, and FROM needs a table or a subquery.`, t.pos)
    const alias = this.alias()
    if (this.isWord('WITH') && this.tokens[this.i + 1].text === '(') { // WITH (NOLOCK) and other hints change nothing here
      while (!this.isOp(')') && this.cur.type !== 'end') this.i++
      this.expectOp(')')
    }
    return { table: t.text.toLowerCase(), query: null, alias: (alias ?? t.text).toLowerCase(), pos }
  }

  // ── expressions: precedence climbing ─────────────────────────────
  expr(min = 0): Expr {
    let left = this.prefix()
    for (;;) {
      const t = this.cur
      const op = t.type === 'op' ? t.text : t.type === 'word' ? t.text.toUpperCase() : ''
      if (op === '::') { // PostgreSQL's short way to write CAST
        this.i++
        left = this.castTo()(left)
        continue
      }
      const prec = Object.hasOwn(PRECEDENCE, op) ? PRECEDENCE[op] : 0
      if (!prec || prec <= min) return left

      if (op === 'SIMILAR' || op === 'GLOB') throw new SqlError(`${op === 'GLOB' ? op : 'SIMILAR TO'} isn't supported. Use LIKE, or REGEXP for a regular expression.`, t.pos)
      if (op === 'COLLATE') throw new SqlError("COLLATE isn't supported. To ignore upper and lower case, use LOWER(…) on both sides.", t.pos)
      if (op === 'ISNULL' || op === 'NOTNULL') {
        this.i++
        left = { kind: 'isnull', arg: left, negated: op === 'NOTNULL', type: UNTYPED }
      } else if (t.type === 'op' && op === 'IS') {
        this.i++
        left = { kind: 'bin', op: 'IS', left, right: this.expr(prec), type: UNTYPED, pos: t.pos }
      } else if (op === 'IS') {
        this.i++
        let negated = this.takeWord('NOT')
        if (this.takeWord('NULL')) left = { kind: 'isnull', arg: left, negated, type: UNTYPED }
        else if (this.isWord('TRUE') || this.isWord('FALSE')) {
          const wanted = this.takeWord('TRUE') || (this.i++, false)
          left = caseWhen(wanted ? left : { kind: 'not', arg: left, type: UNTYPED }, literal(negated ? 0 : 1, 'BOOLEAN'), literal(negated ? 1 : 0, 'BOOLEAN'))
        } else {
          if (this.takeWord('DISTINCT')) {
            this.expectWord('FROM')
            negated = !negated
          }
          left = { kind: 'bin', op: negated ? 'IS NOT' : 'IS', left, right: this.expr(prec), type: UNTYPED, pos: t.pos }
        }
      } else if (op.includes('~~')) { // how PostgreSQL writes LIKE and ILIKE in its own views
        this.i++
        left = { kind: 'like', arg: left, pattern: this.expr(prec), negated: op.startsWith('!'), type: UNTYPED }
      } else if (op.includes('~')) {
        this.i++
        const match = call('REGEXP_LIKE', [left, this.expr(prec), ...(op.endsWith('*') ? [literal('i', 'TEXT')] : [])], t.pos)
        left = op.startsWith('!') ? { kind: 'not', arg: match, type: UNTYPED } : match
      } else if (op === 'NOT' || op === 'IN' || op === 'LIKE' || op === 'ILIKE' || op === 'REGEXP' || op === 'RLIKE' || op === 'BETWEEN') {
        const negated = this.takeWord('NOT')
        if (this.takeWord('IN')) {
          this.expectOp('(', '"(" and a list of values')
          if (this.startsQuery()) {
            const inside = this.subquery('in', left, t.pos)
            left = negated ? { kind: 'not', arg: inside, type: UNTYPED } : inside
            continue
          }
          const list: Expr[] = []
          do list.push(this.expr())
          while (this.takeOp(','))
          this.expectOp(')')
          left = { kind: 'in', arg: left, list, negated, type: UNTYPED }
        } else if (this.takeWord('REGEXP') || this.takeWord('RLIKE')) {
          const match = call('REGEXP_LIKE', [left, this.expr(prec), literal('i', 'TEXT')], t.pos)
          left = negated ? { kind: 'not', arg: match, type: UNTYPED } : match
        } else if (this.takeWord('LIKE') || this.takeWord('ILIKE')) {
          left = { kind: 'like', arg: left, pattern: this.expr(prec), negated, type: UNTYPED }
          if (this.takeWord('ESCAPE')) {
            const mark = this.cur
            if (mark.type !== 'string' || [...mark.text].length !== 1) this.fail('a single character in quotes after ESCAPE')
            this.i++
            left.escape = mark.text
          }
        } else if (this.takeWord('BETWEEN')) {
          const lo = this.expr(prec)
          this.expectWord('AND')
          const hi = this.expr(prec)
          // BETWEEN is shorthand, so expand it here and the optimizer only has to know about >= and <=.
          const range: Expr = {
            kind: 'bin', op: 'AND', type: UNTYPED,
            left: { kind: 'bin', op: '>=', left, right: lo, type: UNTYPED, pos: t.pos },
            right: { kind: 'bin', op: '<=', left, right: hi, type: UNTYPED, pos: t.pos },
          }
          left = negated ? { kind: 'not', arg: range, type: UNTYPED } : range
        } else this.fail('IN, LIKE or BETWEEN after NOT')
      } else {
        this.i++
        if (COMPARISONS.has(op) && (this.isWord('ANY') || this.isWord('SOME') || this.isWord('ALL'))) {
          left = this.anyOrAll(left, op, t.pos)
          continue
        }
        const right = this.expr(prec)
        if (isInterval(right) && (op === '+' || op === '-')) left = shift(left, right, op === '+' ? 1 : -1)
        else if (op === 'DIV') left = { kind: 'cast', arg: { kind: 'bin', op: '/', left, right, type: UNTYPED, pos: t.pos }, type: 'INTEGER' }
        else left = { kind: 'bin', op: (op === 'MOD' ? '%' : op) as BinOp, left, right, type: UNTYPED, pos: t.pos }
      }
    }
  }

  /** = ANY (SELECT …) is IN, and <> ALL (SELECT …) is NOT IN. */
  anyOrAll(left: Expr, op: string, pos: number): Expr {
    const all = this.isWord('ALL')
    this.i++
    this.expectOp('(', '"(" and a SELECT')
    if (this.isWord('ARRAY') && (all ? op === '<>' : op === '=')) { // = ANY (ARRAY[1, 2]) is IN (1, 2)
      const array = /ARRAY\s*\[([^\]]*)\]/iy
      array.lastIndex = this.cur.pos
      const found = array.exec(this.sql)
      if (!found) this.fail('a list of values')
      const list = new Parser(`VALUES (${found![1]})`).query().body
      while (!(this.isOp(')') && this.cur.pos >= array.lastIndex) && this.cur.type !== 'end') this.i++ // and any ::text[] after it
      this.expectOp(')')
      return { kind: 'in', arg: left, list: list.kind === 'values' ? list.rows[0] : [], negated: all, type: UNTYPED }
    }
    if (!this.startsQuery()) this.fail('a SELECT')
    if (!(all ? op === '<>' : op === '=')) {
      const edge = op.startsWith('>') === all ? 'MAX' : 'MIN'
      throw new SqlError(op === '=' || op === '<>' ? `${op} ${all ? 'ALL' : 'ANY'} isn't supported. Use IN or NOT IN.` : `${op} ${all ? 'ALL' : 'ANY'} isn't supported. Compare with (SELECT ${edge}(…) …) instead.`, pos)
    }
    const inside = this.subquery('in', left, pos)
    return all ? { kind: 'not', arg: inside, type: UNTYPED } : inside
  }

  /** (a, b) = (1, 2), or (a, b) IN a list or a subquery. The opening bracket and the first value have been read. */
  row(first: Expr, pos: number): Expr {
    const rest = () => {
      const more: Expr[] = []
      while (this.takeOp(',')) more.push(this.expr())
      this.expectOp(')')
      return more
    }
    const left = [first, ...rest()]
    const equal = (right: Expr[]): Expr => {
      if (right.length !== left.length) throw new SqlError(`These have to have the same number of values, but there are ${left.length} on the left and ${right.length} on the right.`, pos)
      return left.map((l, i): Expr => ({ kind: 'bin', op: '=', left: l, right: right[i], type: UNTYPED, pos })).reduce((a, b) => ({ kind: 'bin', op: 'AND', left: a, right: b, type: UNTYPED }))
    }
    const row = () => (this.expectOp('(', '"(" and as many values'), equal([this.expr(), ...rest()]))
    const negated = this.isOp('<>') || (this.isWord('NOT') && this.isWord('IN', 1))
    const no = (e: Expr): Expr => (negated ? { kind: 'not', arg: e, type: UNTYPED } : e)
    if (this.takeOp('=') || this.takeOp('<>')) return no(row())
    this.takeWord('NOT')
    if (!this.takeWord('IN')) this.fail('=, <> or IN after a list in brackets')
    this.expectOp('(', '"(" and a list or a SELECT')
    if (!this.startsQuery()) {
      const rows = [row()]
      while (this.takeOp(',')) rows.push(row())
      this.expectOp(')')
      return no(rows.reduce((a, b) => ({ kind: 'bin', op: 'OR', left: a, right: b, type: UNTYPED })))
    }
    if (negated) throw new SqlError("NOT IN with several columns isn't supported. Use NOT EXISTS (SELECT …) with a condition for each column.", pos)
    const start = this.cur.pos
    const query = this.query()
    const text = this.sql.slice(start, this.cur.pos).replace(/\s+/g, ' ').trim()
    this.expectOp(')', '")" to close this subquery')
    // The same as: does a row exist whose columns equal these?
    const columns = left.map((_, i) => `${i + 1}`)
    const where = equal(columns.map((name) => ({ kind: 'col', id: '', table: '#row', name, type: UNTYPED, pos })))
    const from: TableRef = { table: null, query, columns, alias: '#row', pos }
    const body: Select = { kind: 'select', distinct: false, items: [{ kind: 'expr', expr: literal(1, 'INTEGER') }], from, joins: [], where, groupBy: [], having: null }
    const exists: Query = { with: [], body, orderBy: [], limit: null, offset: 0 }
    return { kind: 'sub', mode: 'exists', arg: null, query: exists, text: `(${text})`, type: UNTYPED, pos }
  }

  prefix(): Expr {
    const t = this.cur
    if (this.takeWord('NOT')) return { kind: 'not', arg: this.expr(3), type: UNTYPED }
    if (this.takeOp('-')) return { kind: 'neg', arg: this.expr(8), type: UNTYPED }
    if (this.takeOp('+')) return this.expr(8)
    if (this.takeWord('EXISTS')) {
      this.expectOp('(', '"(" and a SELECT')
      if (!this.startsQuery()) this.fail('a SELECT after EXISTS')
      return this.subquery('exists', null, t.pos)
    }
    if (this.takeOp('(')) {
      if (this.startsQuery()) return this.subquery('scalar', null, t.pos)
      const inner = this.expr()
      if (this.isOp(',')) return this.row(inner, t.pos)
      this.expectOp(')', '")" to close this bracket')
      return inner
    }
    if (t.type === 'int' || t.type === 'real') {
      this.i++
      if (t.type === 'int' && !Number.isSafeInteger(Number(t.text))) throw new SqlError("Whole numbers go up to 9,007,199,254,740,991 here, so this one can't be kept exactly. If it's an id, put it in quotes.", t.pos)
      return { kind: 'lit', value: Number(t.text), type: t.type === 'int' ? 'INTEGER' : 'REAL' }
    }
    if (t.type === 'string') {
      this.i++
      return { kind: 'lit', value: t.text, type: 'TEXT' }
    }
    if (this.takeWord('NULL')) return { kind: 'lit', value: null, type: 'NULL' }
    if (this.takeWord('TRUE')) return { kind: 'lit', value: 1, type: 'BOOLEAN' }
    if (this.takeWord('FALSE')) return { kind: 'lit', value: 0, type: 'BOOLEAN' }
    if (this.takeWord('CASE')) return this.caseExpr()
    const after = this.tokens[this.i + 1]
    if (t.type === 'word' && after?.type === 'op' && after.text === '(') {
      const special = this.specialCall(t, t.text.toUpperCase())
      if (special) return special
      if (this.isWord('LEFT') || this.isWord('RIGHT')) { // words of their own in FROM, functions here
        this.i += 2
        return this.call(t)
      }
    }
    if (this.isWord('INTERVAL') && (['string', 'int', 'real'].includes(after.type) || (after.type === 'op' && (after.text === '(' || after.text === '-')) || (after.type === 'word' && unitOf(this.tokens[this.i + 2].text)))) {
      this.i++
      return this.interval(t.pos)
    }
    if (t.type === 'word' && after?.type === 'string') {
      // DATE '2026-03-15', and N'text' or E'text' with nothing in between
      const prefix = after.pos === t.end && /^[ne]$/i.test(t.text)
      if (prefix || /^(date|time|timestamp|timestamptz|datetime)$/i.test(t.text)) {
        this.i += 2
        const text = literal(after.text, 'TEXT')
        return !prefix && /^date$/i.test(t.text) ? call('DATE', [text], t.pos) : text
      }
    }

    const first = this.name('a column, value or expression')
    if (first.type === 'word' && this.takeOp('(')) return this.call(first)
    if (first.type === 'word' && !this.isOp('.')) {
      const now = today(first.text)
      if (now) return now
    }
    if (this.takeOp('.')) {
      let column = this.name(`a column of ${first.text}`)
      let owner = first
      if (this.takeOp('.')) [owner, column] = [column, this.name(`a column of ${column.text}`)] // schema.table.column
      return { kind: 'col', id: '', table: owner.text.toLowerCase(), name: column.text.toLowerCase(), type: UNTYPED, pos: owner.pos, namePos: column.pos }
    }
    return { kind: 'col', id: '', name: first.text.toLowerCase(), type: UNTYPED, pos: first.pos, ...(first.type === 'quoted' && { quoted: first.text }) }
  }

  /** Calls with words between their values, such as EXTRACT(MONTH FROM placed_on). Returns null for ordinary ones. */
  specialCall(name: Token, fn: string): Expr | null {
    const open = () => (this.i += 2)
    const close = () => this.expectOp(')')
    /** Whether `word` comes before this call's closing bracket. */
    const has = (word: string) => {
      let depth = 0
      for (let i = this.i + 1; i < this.tokens.length; i++) {
        const t = this.tokens[i]
        if (t.type === 'op' && t.text === '(') depth++
        else if (t.type === 'op' && t.text === ')' && --depth === 0) return false
        else if (depth === 1 && t.type === 'word' && t.text.toUpperCase() === word) return true
      }
      return false
    }
    switch (fn) {
      case 'CAST': case 'TRY_CAST': case 'SAFE_CAST': {
        open()
        const arg = this.expr()
        this.expectWord('AS')
        const cast = this.castTo()
        close()
        return cast(arg)
      }
      case 'CONVERT': {
        open()
        // CONVERT(INT, x) in SQL Server, CONVERT(x, SIGNED) in MySQL
        const start = this.i
        if (this.cur.type === 'word' && typeNamed(this.cur.text)) {
          const cast = this.castTo()
          if (this.takeOp(',')) {
            const value = this.expr()
            if (this.isOp(',')) throw new SqlError("CONVERT with a style isn't supported. For dates, use FORMAT(…, 'yyyy-MM-dd').", this.cur.pos)
            close()
            return cast(value)
          }
          this.i = start
        }
        const value = this.expr()
        this.expectOp(',', '"," and a type')
        const cast = this.castTo()
        close()
        return cast(value)
      }
      case 'EXTRACT': {
        open()
        const part = this.expr()
        this.expectWord('FROM')
        const from = this.expr()
        close()
        return translate('EXTRACT', [part, from], name.pos)
      }
      case 'POSITION': {
        open()
        const part = this.expr(4)
        if (!this.takeOp(',')) this.expectWord('IN')
        const inside = this.expr()
        close()
        return translate('POSITION', [part, inside], name.pos)
      }
      case 'TRIM': {
        if (!has('FROM')) return null
        open()
        const side = this.takeWord('LEADING') ? 'LTRIM' : this.takeWord('TRAILING') ? 'RTRIM' : (this.takeWord('BOTH'), 'TRIM')
        const marks = this.isWord('FROM') ? [] : [this.expr()]
        this.expectWord('FROM')
        const from = this.expr()
        close()
        return call(side, [from, ...marks], name.pos)
      }
      case 'SUBSTRING': {
        if (!has('FROM')) return null
        open()
        const args = [this.expr()]
        this.expectWord('FROM')
        args.push(this.expr())
        if (this.takeWord('FOR')) args.push(this.expr())
        close()
        return call('SUBSTR', args, name.pos)
      }
    }
    return null
  }

  /** INTERVAL '7 days', INTERVAL '7' DAY or INTERVAL 7 DAY. The word itself has been read. */
  interval(pos: number): Expr {
    const args: Expr[] = []
    const t = this.cur
    if (t.type === 'string' && /[a-z]/i.test(t.text)) {
      this.i++
      return intervalOf(t.text, t.pos)
    } else {
      let amount = this.prefix()
      if (amount.kind === 'lit' && typeof amount.value === 'string' && Number.isFinite(Number(amount.value))) amount = literal(Number(amount.value), Number.isInteger(Number(amount.value)) ? 'INTEGER' : 'REAL')
      const by = this.name('a unit such as DAY or MONTH')
      args.push(amount, unit(literal(by.text, 'TEXT'), by.pos))
    }
    return call('INTERVAL', args, pos)
  }

  /** The opening bracket has been read already. */
  subquery(mode: Subquery['mode'], arg: Expr | null, pos: number): Subquery {
    const start = this.cur.pos
    const query = this.query()
    const text = this.sql.slice(start, this.cur.pos).replace(/\s+/g, ' ').trim()
    this.expectOp(')', '")" to close this subquery')
    return { kind: 'sub', mode, arg, query, text: `(${text})`, type: UNTYPED, pos }
  }

  call(name: Token): Expr {
    const fn = name.text.toUpperCase()
    let e = this.plainCall(name, fn)
    if (this.takeWord('FILTER')) {
      if (e.kind !== 'agg') throw new SqlError(`FILTER only works with aggregates, and ${fn} isn't one.`, name.pos)
      this.expectOp('(', '"(" and WHERE')
      this.expectWord('WHERE')
      // Aggregates skip NULLs, so turning unwanted rows into NULL leaves them out.
      e = { ...e, arg: caseWhen(this.expr(), e.arg ?? literal(1, 'INTEGER'), null) }
      this.expectOp(')')
    }
    if (!this.takeWord('OVER')) {
      if (WINDOW_ONLY.has(fn)) throw new SqlError(`${fn} needs a window. Write ${fn}(…) OVER (ORDER BY …).`, name.pos)
      return fn === 'TOTAL' && e.kind === 'agg' ? { kind: 'func', name: 'COALESCE', args: [{ kind: 'cast', arg: e, type: 'REAL' }, literal(0, 'REAL')], type: UNTYPED, pos: name.pos } : e
    }
    if (e.kind === 'agg' && (e.distinct || e.order?.length || fn === 'TOTAL')) throw new SqlError(`${fn} can't be used like this inside a window function.`, name.pos)
    const args = e.kind === 'agg' ? [...(e.arg ? [e.arg] : []), ...(e.separator === undefined ? [] : [literal(e.separator, 'TEXT')])] : e.kind === 'func' ? e.args : []
    const kind = e.kind === 'agg' ? e.fn : fn
    if (this.isOp('(')) return this.window(kind, args, name.pos)
    const window: Expr = { kind: 'win', fn: kind, args, partition: [], order: [], frame: null, type: UNTYPED, pos: name.pos }
    this.windows.waiting.push({ name: this.name('"(" or the name of a window'), expr: window })
    return window
  }

  window(fn: string, args: Expr[], pos: number): Expr {
    this.expectOp('(', '"(" after OVER')
    const partition: Expr[] = []
    if (this.takeWord('PARTITION')) {
      this.expectWord('BY')
      do partition.push(this.expr())
      while (this.takeOp(','))
    }
    const order = this.takeWord('ORDER') ? this.orderBy() : []
    let frame: Frame | null = null
    const unit = this.takeWord('ROWS') ? 'rows' : this.takeWord('RANGE') ? 'range' : this.takeWord('GROUPS') ? 'groups' : null
    if (unit) {
      const at = this.cur.pos
      let start: FrameEdge
      let end: FrameEdge = { kind: 'current', offset: 0 }
      if (this.takeWord('BETWEEN')) {
        start = this.frameEdge()
        this.expectWord('AND')
        end = this.frameEdge()
      } else start = this.frameEdge()
      if (start.offset > end.offset) throw new SqlError('This window frame starts after it ends.', at)
      frame = { unit, start, end }
    }
    this.expectOp(')', '")" to close the window')
    return { kind: 'win', fn, args, partition, order, frame, type: UNTYPED, pos }
  }

  frameEdge(): FrameEdge {
    if (this.takeWord('CURRENT')) {
      this.expectWord('ROW')
      return { kind: 'current', offset: 0 }
    }
    const unbounded = this.takeWord('UNBOUNDED')
    let offset = Infinity
    if (!unbounded) {
      const t = this.cur
      if (t.type !== 'int' && t.type !== 'real') this.fail('a number, UNBOUNDED or CURRENT ROW')
      this.i++
      offset = Number(t.text)
    }
    if (this.takeWord('PRECEDING')) return { kind: unbounded ? 'unbounded' : 'preceding', offset: -offset }
    if (this.takeWord('FOLLOWING')) return { kind: unbounded ? 'unbounded' : 'following', offset }
    return this.fail('PRECEDING or FOLLOWING')
  }

  plainCall(name: Token, called: string): Expr {
    const fn = Object.hasOwn(AGGREGATES, called) ? AGGREGATES[called] : called
    if (Object.hasOwn(AGGREGATES, called)) {
      if (this.takeOp('*')) {
        if (fn !== 'COUNT') throw new SqlError(`${fn}(*) isn't valid. Name a column inside ${fn}().`, name.pos)
        this.expectOp(')')
        return { kind: 'agg', fn: 'COUNT', arg: null, distinct: false, type: UNTYPED, pos: name.pos }
      }
      const distinct = this.takeWord('DISTINCT') || (this.takeWord('ALL'), false)
      let arg = this.expr()
      if (called === 'COUNT_IF' || called === 'COUNTIF') arg = caseWhen(arg, literal(1, 'INTEGER'), null)
      const joins = fn === 'GROUP_CONCAT'
      if (this.isOp(',') && (fn === 'MIN' || fn === 'MAX')) {
        // With several values, MIN and MAX compare them instead of aggregating.
        const args = [arg]
        while (this.takeOp(',')) args.push(this.expr())
        this.expectOp(')')
        return { kind: 'func', name: fn, args, type: UNTYPED, pos: name.pos }
      }
      let separator = ','
      if (joins && this.takeOp(',')) {
        const t = this.cur
        if (t.type !== 'string') this.fail('a separator in quotes')
        separator = t.text
        this.i++
      }
      let order = joins && this.takeWord('ORDER') ? this.orderBy() : []
      if (joins && this.takeWord('SEPARATOR')) { // MySQL puts it last
        const t = this.cur
        if (t.type !== 'string') this.fail('a separator in quotes')
        separator = t.text
        this.i++
      }
      let fraction: number | undefined
      if (fn === 'PERCENTILE') {
        // PERCENTILE_CONT(0.9) WITHIN GROUP (ORDER BY amount), or PERCENTILE_CONT(amount, 0.9)
        const at = this.takeOp(',') ? this.expr() : arg
        if (at.kind !== 'lit' || typeof at.value !== 'number' || at.value < 0 || at.value > 1) throw new SqlError('PERCENTILE_CONT needs a number from 0 to 1, such as 0.5 for the middle.', name.pos)
        fraction = at.value
        if (at === arg && !(this.isOp(')') && this.isWord('WITHIN', 1))) throw new SqlError('Say what to sort: PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY amount).', name.pos)
      }
      if (called === 'COUNT' && distinct && this.isOp(',')) throw new SqlError("COUNT(DISTINCT …) takes one column here. To count combinations, count the rows of (SELECT DISTINCT a, b FROM …).", this.cur.pos)
      this.expectOp(')')
      if ((joins || fraction !== undefined) && this.takeWord('WITHIN')) {
        this.expectWord('GROUP')
        this.expectOp('(', '"(" and ORDER BY')
        this.expectWord('ORDER')
        order = this.orderBy()
        this.expectOp(')')
        if (fraction !== undefined) {
          arg = order[0].expr
          if (order[0].desc) fraction = 1 - fraction
          order = []
        }
      }
      const base = { kind: 'agg' as const, arg, distinct, type: UNTYPED, pos: name.pos }
      if (joins) return { ...base, fn: 'GROUP_CONCAT', separator, order }
      if (fraction !== undefined) return fraction === 0.5 ? { ...base, fn: 'MEDIAN' } : { ...base, fn: 'PERCENTILE', fraction }
      return { ...base, fn: (fn === 'TOTAL' ? 'SUM' : fn) as AggFn }
    }
    const args: Expr[] = []
    if (!this.isOp(')')) {
      do args.push(this.expr())
      while (this.takeOp(','))
    }
    this.expectOp(')')
    return translate(fn, args, name.pos) ?? call(fn, args, name.pos)
  }

  caseExpr(): Expr {
    const subject = this.isWord('WHEN') ? null : this.expr()
    const whens: { when: Expr; then: Expr }[] = []
    while (this.takeWord('WHEN')) {
      const test = this.expr()
      this.expectWord('THEN')
      const when: Expr = subject ? { kind: 'bin', op: '=', left: subject, right: test, type: UNTYPED } : test
      whens.push({ when, then: this.expr() })
    }
    if (!whens.length) this.fail('WHEN')
    const otherwise = this.takeWord('ELSE') ? this.expr() : null
    this.expectWord('END')
    return { kind: 'case', whens, otherwise, type: UNTYPED }
  }

  /** Reads a type and says how to turn a value into it. */
  castTo(): (arg: Expr) => Expr {
    const { pos } = this.cur
    const day = dateType(this.cur.text)
    const interval = this.isWord('INTERVAL')
    const { type, scale } = this.typeName()
    if (day) return (arg) => call(day, [arg])
    if (interval) return (arg) => (arg.kind === 'lit' ? intervalOf(String(arg.value), pos) : arg)
    const cast = (arg: Expr): Expr => ({ kind: 'cast', arg, type })
    // DECIMAL(10, 2) keeps two decimals.
    return scale === null ? cast : (arg) => call('ROUND', [cast(arg), literal(scale, 'INTEGER')])
  }
}
