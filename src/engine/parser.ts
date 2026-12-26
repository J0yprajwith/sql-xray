import { SqlError } from './ast.ts'
import type { AggFn, BinOp, Body, ColType, CommonTable, Expr, Frame, FrameEdge, JoinClause, OrderItem, Query, Select, SelectItem, SetOperator, Statement, StoredType, Subquery, TableRef, Values } from './ast.ts'
import { tokenize } from './lexer.ts'
import type { Token } from './lexer.ts'

/** Words that can't be used as a bare alias, because they start the next clause. */
const RESERVED = new Set(
  `select from where group having order limit offset join inner left right full cross outer on as and or not in is null
   like between case when then else end distinct by asc desc union intersect except using natural with exists values set returning window filter over`.split(/\s+/),
)
const AGGREGATES = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'TOTAL', 'GROUP_CONCAT', 'STRING_AGG'])
const CAST_TYPES: Record<string, ColType> = {
  INT: 'INTEGER', INTEGER: 'INTEGER', BIGINT: 'INTEGER', REAL: 'REAL', FLOAT: 'REAL', DOUBLE: 'REAL', TEXT: 'TEXT', VARCHAR: 'TEXT',
}

/** How tightly each binary operator binds. Higher binds first. */
const PRECEDENCE: Record<string, number> = {
  OR: 1, AND: 2, /* NOT: 3 */
  '=': 4, '<>': 4, IS: 4, IN: 4, LIKE: 4, BETWEEN: 4, NOT: 4,
  '<': 5, '<=': 5, '>': 5, '>=': 5,
  '+': 6, '-': 6, '*': 7, '/': 7, '%': 7, '||': 8,
}

/** Functions that mean nothing without OVER. */
const WINDOW_ONLY = new Set(['ROW_NUMBER', 'RANK', 'DENSE_RANK', 'NTILE', 'LAG', 'LEAD', 'FIRST_VALUE', 'LAST_VALUE', 'NTH_VALUE', 'PERCENT_RANK', 'CUME_DIST'])

const UNTYPED: ColType = 'NULL' // the binder fills in the real type

export function parse(sql: string): Query {
  const statement = parseStatement(sql)
  if (statement.kind !== 'query') throw new SqlError('This changes data or tables, and only a SELECT can be used here.', 0)
  return statement.query
}

export function parseStatement(sql: string): Statement {
  return new Parser(sql).statement()
}

/** Shorthand for building the longer form of something. */
const caseWhen = (when: Expr, then: Expr, otherwise: Expr | null): Expr => ({ kind: 'case', whens: [{ when, then }], otherwise, type: UNTYPED })
const literal = (value: number | string | null, type: ColType): Expr => ({ kind: 'lit', value, type })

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
    return this.fail(what)
  }

  // ── statement ────────────────────────────────────────────────────
  statement(): Statement {
    if (this.cur.type === 'end') throw new SqlError('Write a query to get started.', 0)
    const statement = this.anyStatement()
    this.takeOp(';')
    if (this.isWord('RETURNING')) throw new SqlError("RETURNING isn't supported. Run a SELECT afterwards to see the rows.", this.cur.pos)
    const extra = this.tokens[this.i]
    if (extra.type !== 'end') this.fail('the end of the query')
    return statement
  }

  anyStatement(): Statement {
    const { pos } = this.cur
    if (this.startsQuery()) return { kind: 'query', query: this.query() }
    if (this.takeWord('INSERT')) {
      this.expectWord('INTO')
      const table = this.name('a table name')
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
      return { kind: 'insert', table: table.text.toLowerCase(), columns, source: this.query(), pos: table.pos }
    }
    if (this.takeWord('UPDATE')) {
      const table = this.name('a table name')
      const alias = this.alias() ?? table.text
      this.expectWord('SET')
      const set: { column: string; value: Expr; pos: number }[] = []
      do {
        const column = this.name('a column name')
        this.expectOp('=')
        set.push({ column: column.text.toLowerCase(), value: this.expr(), pos: column.pos })
      } while (this.takeOp(','))
      if (this.isWord('FROM')) throw new SqlError("UPDATE … FROM isn't supported. Use a subquery in SET or WHERE instead.", this.cur.pos)
      return { kind: 'update', table: table.text.toLowerCase(), alias: alias.toLowerCase(), set, where: this.takeWord('WHERE') ? this.expr() : null, pos: table.pos }
    }
    if (this.takeWord('DELETE')) {
      this.expectWord('FROM')
      const table = this.name('a table name')
      const alias = this.alias() ?? table.text
      return { kind: 'delete', table: table.text.toLowerCase(), alias: alias.toLowerCase(), where: this.takeWord('WHERE') ? this.expr() : null, pos: table.pos }
    }
    if (this.takeWord('CREATE')) return this.create(pos)
    if (this.takeWord('DROP')) {
      const index = this.takeWord('INDEX')
      if (!index) this.expectWord('TABLE')
      const ifExists = this.takeWord('IF') && (this.expectWord('EXISTS'), true)
      const name = this.name(index ? 'an index name' : 'a table name')
      return index
        ? { kind: 'dropIndex', name: name.text.toLowerCase(), pos: name.pos }
        : { kind: 'dropTable', table: name.text.toLowerCase(), ifExists, pos: name.pos }
    }
    throw new SqlError(`A query starts with SELECT, WITH, INSERT, UPDATE, DELETE, CREATE or DROP, and this one starts with "${this.cur.text}".`, pos)
  }

  create(pos: number): Statement {
    if (this.takeWord('UNIQUE')) throw new SqlError("UNIQUE indexes aren't supported. Leave out UNIQUE.", pos)
    if (this.takeWord('INDEX')) {
      if (!this.isWord('ON')) this.name('an index name or ON') // indexes are named after their column, whatever is asked for
      this.expectWord('ON')
      const table = this.name('a table name')
      this.expectOp('(', '"(" and a column')
      const column = this.name('a column name')
      if (this.isOp(',')) throw new SqlError('An index covers one column here. Make one index for each.', this.cur.pos)
      this.expectOp(')')
      return { kind: 'createIndex', table: table.text.toLowerCase(), column: column.text.toLowerCase(), pos: table.pos, columnPos: column.pos }
    }
    if (this.isWord('VIEW')) throw new SqlError("Views aren't supported. Use WITH, or CREATE TABLE … AS to keep the result.", this.cur.pos)
    this.expectWord('TABLE')
    let ifNotExists = false
    if (this.takeWord('IF')) {
      this.expectWord('NOT')
      this.expectWord('EXISTS')
      ifNotExists = true
    }
    const table = this.name('a table name')
    const base = { kind: 'createTable' as const, table: table.text.toLowerCase(), ifNotExists, pos: table.pos }
    if (this.takeWord('AS')) return { ...base, columns: null, source: this.query() }
    this.expectOp('(', '"(" and the columns')
    const columns: { name: string; type: StoredType }[] = []
    do {
      const name = this.name('a column name')
      const type = this.storedType()
      if (columns.some((c) => c.name === name.text.toLowerCase())) throw new SqlError(`There are two columns called ${name.text}.`, name.pos)
      columns.push({ name: name.text.toLowerCase(), type })
      if (this.isWord('PRIMARY') || this.isWord('NOT') || this.isWord('UNIQUE') || this.isWord('DEFAULT') || this.isWord('REFERENCES') || this.isWord('CHECK')) {
        throw new SqlError(`Constraints such as ${this.cur.text.toUpperCase()} aren't supported. Give each column a name and a type.`, this.cur.pos)
      }
    } while (this.takeOp(','))
    this.expectOp(')')
    return { ...base, columns, source: null }
  }

  storedType(): StoredType {
    const type = CAST_TYPES[this.cur.text.toUpperCase()]
    if (!type) this.fail('INTEGER, REAL or TEXT')
    this.i++
    if (this.takeOp('(')) {
      // VARCHAR(50): the length is allowed and ignored, as in SQLite
      this.wholeNumber('(')
      this.expectOp(')')
    }
    return type as StoredType
  }

  startsQuery() {
    return this.isWord('SELECT') || this.isWord('WITH') || this.isWord('VALUES')
  }

  query(): Query {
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
        this.expectOp('(', '"(" and a SELECT')
        const query = this.query()
        this.expectOp(')', '")" to close this subquery')
        tables.push({ name: name.text.toLowerCase(), columns, query, recursive, pos: name.pos })
      } while (this.takeOp(','))
    }

    const outerWindows = this.windows
    this.windows = { waiting: [], known: new Map() }
    let body: Body = this.core()
    for (;;) {
      const { pos } = this.cur
      let op: SetOperator
      if (this.takeWord('UNION')) op = this.takeWord('ALL') ? 'UNION ALL' : 'UNION'
      else if (this.takeWord('INTERSECT')) op = 'INTERSECT'
      else if (this.takeWord('EXCEPT')) op = 'EXCEPT'
      else break
      body = { kind: 'compound', op, left: body, right: this.core(), pos }
    }

    const orderBy = this.takeWord('ORDER') ? this.orderBy() : []
    this.nameWindows()
    this.windows = outerWindows
    let limit: number | null = null
    let offset = 0
    if (this.takeWord('LIMIT')) {
      limit = this.wholeNumber('LIMIT')
      if (this.takeWord('OFFSET')) offset = this.wholeNumber('OFFSET')
      else if (this.takeOp(',')) [offset, limit] = [limit, this.wholeNumber('the comma')] // LIMIT 10, 5 skips 10 and takes 5
    }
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
    const items: SelectItem[] = []
    do items.push(this.selectItem())
    while (this.takeOp(','))

    const from = this.takeWord('FROM') ? this.tableRef() : null
    const joins = from ? this.joins() : []
    const where = this.takeWord('WHERE') ? this.expr() : null
    const groupBy: Expr[] = []
    if (this.takeWord('GROUP')) {
      this.expectWord('BY')
      do groupBy.push(this.expr())
      while (this.takeOp(','))
    }
    const having = this.takeWord('HAVING') ? this.expr() : null
    if (this.takeWord('WINDOW')) {
      do {
        const name = this.name('a name for the window')
        this.expectWord('AS')
        this.windows.known.set(name.text.toLowerCase(), this.window('', [], name.pos) as Extract<Expr, { kind: 'win' }>)
      } while (this.takeOp(','))
    }
    return { kind: 'select', distinct, items, from, joins, where, groupBy, having }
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

  alias(): string | undefined {
    if (this.takeWord('AS')) return this.name('a name after AS').text
    const t = this.cur
    if (t.type === 'quoted' || (t.type === 'word' && !RESERVED.has(t.text.toLowerCase()))) {
      this.i++
      return t.text
    }
    return undefined
  }

  tableRef(): TableRef {
    const { pos } = this.cur
    if (this.takeOp('(')) {
      if (!this.startsQuery()) this.fail('a SELECT inside these brackets')
      const query = this.query()
      this.expectOp(')', '")" to close this subquery')
      const alias = this.alias()
      if (!alias) this.fail('a name for this subquery, such as AS t')
      return { table: null, query, alias: alias.toLowerCase(), pos }
    }
    const t = this.name('a table name')
    const alias = this.alias()
    return { table: t.text.toLowerCase(), query: null, alias: (alias ?? t.text).toLowerCase(), pos }
  }

  // ── expressions: precedence climbing ─────────────────────────────
  expr(min = 0): Expr {
    let left = this.prefix()
    for (;;) {
      const t = this.cur
      const op = t.type === 'op' ? t.text : t.type === 'word' ? t.text.toUpperCase() : ''
      const prec = Object.hasOwn(PRECEDENCE, op) ? PRECEDENCE[op] : 0
      if (!prec || prec <= min) return left

      if (op === 'IS') {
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
      } else if (op === 'NOT' || op === 'IN' || op === 'LIKE' || op === 'BETWEEN') {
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
        } else if (this.takeWord('LIKE')) {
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
        left = { kind: 'bin', op: op as BinOp, left, right: this.expr(prec), type: UNTYPED, pos: t.pos }
      }
    }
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
      this.expectOp(')', '")" to close this bracket')
      return inner
    }
    if (t.type === 'int' || t.type === 'real') {
      this.i++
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
    if (this.isWord('CAST') && this.tokens[this.i + 1].text === '(') return this.castExpr()

    const first = this.name('a column, value or expression')
    if (first.type === 'word' && this.takeOp('(')) return this.call(first)
    if (this.takeOp('.')) {
      const column = this.name(`a column of ${first.text}`)
      return { kind: 'col', id: '', table: first.text.toLowerCase(), name: column.text.toLowerCase(), type: UNTYPED, pos: first.pos, namePos: column.pos }
    }
    return { kind: 'col', id: '', name: first.text.toLowerCase(), type: UNTYPED, pos: first.pos }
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

  plainCall(name: Token, fn: string): Expr {
    if (AGGREGATES.has(fn)) {
      if (this.takeOp('*')) {
        if (fn !== 'COUNT') throw new SqlError(`${fn}(*) isn't valid. Name a column inside ${fn}().`, name.pos)
        this.expectOp(')')
        return { kind: 'agg', fn: 'COUNT', arg: null, distinct: false, type: UNTYPED, pos: name.pos }
      }
      const distinct = this.takeWord('DISTINCT')
      const arg = this.expr()
      const joins = fn === 'GROUP_CONCAT' || fn === 'STRING_AGG'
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
      const order = joins && this.takeWord('ORDER') ? this.orderBy() : []
      this.expectOp(')')
      const base = { kind: 'agg' as const, arg, distinct, type: UNTYPED, pos: name.pos }
      return joins ? { ...base, fn: 'GROUP_CONCAT', separator, order } : { ...base, fn: (fn === 'TOTAL' ? 'SUM' : fn) as AggFn }
    }
    const args: Expr[] = []
    if (!this.isOp(')')) {
      do args.push(this.expr())
      while (this.takeOp(','))
    }
    this.expectOp(')')
    // Two shorthands, spelled out here so nothing later has to know about them.
    if (fn === 'IFNULL' && args.length === 2) return { kind: 'func', name: 'COALESCE', args, type: UNTYPED, pos: name.pos }
    if (fn === 'IIF' && args.length === 3) return caseWhen(args[0], args[1], args[2])
    if (fn === 'NULLIF' && args.length === 2) {
      const when: Expr = { kind: 'bin', op: '=', left: args[0], right: args[1], type: UNTYPED, pos: name.pos }
      return { kind: 'case', whens: [{ when, then: { kind: 'lit', value: null, type: 'NULL' } }], otherwise: args[0], type: UNTYPED }
    }
    return { kind: 'func', name: fn, args, type: UNTYPED, pos: name.pos }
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

  castExpr(): Expr {
    this.i++
    this.expectOp('(')
    const arg = this.expr()
    this.expectWord('AS')
    const type = this.storedType()
    this.expectOp(')')
    return { kind: 'cast', arg, type }
  }
}
