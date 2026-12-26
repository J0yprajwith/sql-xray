import { SqlError } from './ast.ts'
import type { AggFn, BinOp, ColType, Expr, JoinClause, OrderItem, Select, SelectItem, TableRef } from './ast.ts'
import { tokenize } from './lexer.ts'
import type { Token } from './lexer.ts'

/** Words that can't be used as a bare alias, because they start the next clause. */
const RESERVED = new Set(
  `select from where group having order limit offset join inner left right full cross outer on as and or not in is null
   like between case when then else end distinct by asc desc union intersect except using natural`.split(/\s+/),
)
const AGGREGATES = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'])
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

const UNTYPED: ColType = 'NULL' // the binder fills in the real type

export function parse(sql: string): Select {
  return new Parser(tokenize(sql)).statement()
}

class Parser {
  tokens: Token[]
  i = 0
  constructor(tokens: Token[]) {
    this.tokens = tokens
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
  statement(): Select {
    if (this.cur.type === 'end') throw new SqlError('Write a SELECT query to get started.', 0)
    if (!this.isWord('SELECT')) throw new SqlError(`Only SELECT queries are supported, and this one starts with "${this.cur.text}".`, this.cur.pos)
    this.i++
    const distinct = this.takeWord('DISTINCT')
    const items: SelectItem[] = []
    do items.push(this.selectItem())
    while (this.takeOp(','))

    this.expectWord('FROM')
    const from = this.tableRef()
    const joins: JoinClause[] = []
    for (;;) {
      if (this.takeOp(',')) {
        joins.push({ type: 'inner', ref: this.tableRef(), on: null })
        continue
      }
      let type: JoinClause['type'] = 'inner'
      let needsOn = true
      if (this.isWord('RIGHT') || this.isWord('FULL') || this.isWord('NATURAL')) {
        throw new SqlError(`${this.cur.text.toUpperCase()} JOIN isn't supported. Use JOIN or LEFT JOIN.`, this.cur.pos)
      } else if (this.takeWord('LEFT')) {
        this.takeWord('OUTER')
        type = 'left'
        this.expectWord('JOIN')
      } else if (this.takeWord('INNER')) {
        this.expectWord('JOIN')
      } else if (this.takeWord('CROSS')) {
        this.expectWord('JOIN')
        needsOn = false
      } else if (!this.takeWord('JOIN')) break
      const ref = this.tableRef()
      let on: Expr | null = null
      if (needsOn) {
        if (!this.takeWord('ON')) this.fail(`ON, to say how ${ref.table} joins`)
        on = this.expr()
      }
      joins.push({ type, ref, on })
    }

    const where = this.takeWord('WHERE') ? this.expr() : null
    const groupBy: Expr[] = []
    if (this.takeWord('GROUP')) {
      this.expectWord('BY')
      do groupBy.push(this.expr())
      while (this.takeOp(','))
    }
    const having = this.takeWord('HAVING') ? this.expr() : null
    const orderBy: OrderItem[] = []
    if (this.takeWord('ORDER')) {
      this.expectWord('BY')
      do {
        const expr = this.expr()
        const desc = this.takeWord('DESC')
        if (!desc) this.takeWord('ASC')
        orderBy.push({ expr, desc })
      } while (this.takeOp(','))
    }
    let limit: number | null = null
    let offset = 0
    if (this.takeWord('LIMIT')) {
      limit = this.wholeNumber('LIMIT')
      if (this.takeWord('OFFSET')) offset = this.wholeNumber('OFFSET')
    }
    this.takeOp(';')
    if (this.isWord('UNION') || this.isWord('INTERSECT') || this.isWord('EXCEPT')) {
      throw new SqlError(`${this.cur.text.toUpperCase()} isn't supported yet. Run one SELECT at a time.`, this.cur.pos)
    }
    const extra = this.tokens[this.i]
    if (extra.type !== 'end') this.fail('the end of the query')
    return { distinct, items, from, joins, where, groupBy, having, orderBy, limit, offset }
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
    if (this.isOp('(')) throw new SqlError("Subqueries aren't supported yet. Name a table here.", this.cur.pos)
    const t = this.name('a table name')
    const alias = this.alias()
    return { table: t.text.toLowerCase(), alias: (alias ?? t.text).toLowerCase(), pos: t.pos }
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
        const negated = this.takeWord('NOT')
        this.expectWord('NULL')
        left = { kind: 'isnull', arg: left, negated, type: UNTYPED }
      } else if (op === 'NOT' || op === 'IN' || op === 'LIKE' || op === 'BETWEEN') {
        const negated = this.takeWord('NOT')
        if (this.takeWord('IN')) {
          this.expectOp('(', '"(" and a list of values')
          if (this.isWord('SELECT')) throw new SqlError("Subqueries aren't supported yet. List the values instead.", this.cur.pos)
          const list: Expr[] = []
          do list.push(this.expr())
          while (this.takeOp(','))
          this.expectOp(')')
          left = { kind: 'in', arg: left, list, negated, type: UNTYPED }
        } else if (this.takeWord('LIKE')) {
          left = { kind: 'like', arg: left, pattern: this.expr(prec), negated, type: UNTYPED }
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
    if (this.takeOp('(')) {
      if (this.isWord('SELECT')) throw new SqlError("Subqueries aren't supported yet.", this.cur.pos)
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

  call(name: Token): Expr {
    const fn = name.text.toUpperCase()
    if (AGGREGATES.has(fn)) {
      if (this.takeOp('*')) {
        if (fn !== 'COUNT') throw new SqlError(`${fn}(*) isn't valid. Name a column inside ${fn}().`, name.pos)
        this.expectOp(')')
        return { kind: 'agg', fn: 'COUNT', arg: null, distinct: false, type: UNTYPED, pos: name.pos }
      }
      const distinct = this.takeWord('DISTINCT')
      const arg = this.expr()
      this.expectOp(')')
      return { kind: 'agg', fn: fn as AggFn, arg, distinct, type: UNTYPED, pos: name.pos }
    }
    const args: Expr[] = []
    if (!this.isOp(')')) {
      do args.push(this.expr())
      while (this.takeOp(','))
    }
    this.expectOp(')')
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
    const t = this.cur
    const type = CAST_TYPES[t.text.toUpperCase()]
    if (!type) this.fail('INTEGER, REAL or TEXT')
    this.i++
    this.expectOp(')')
    return { kind: 'cast', arg, type }
  }
}
