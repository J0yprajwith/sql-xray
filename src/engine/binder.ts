import { SqlError } from './ast.ts'
import type { ColType, Compound, Expr, Frame, OrderItem, Query, Select, Subquery, TableRef } from './ast.ts'
import type { Catalog } from './catalog.ts'
import { FUNCTIONS, children, joinAnd, mapChildren, show, some, splitAnd } from './expr.ts'
import { node, schema } from './plan.ts'
import type { AggSpec, Plan, SortKey, WindowSpec } from './plan.ts'

export interface OutputColumn {
  name: string
  type: ColType
}

export interface BoundQuery {
  plan: Plan
  output: OutputColumn[]
}

const isNumber = (t: ColType) => t === 'INTEGER' || t === 'REAL' || t === 'NULL'
const isCondition = (t: ColType) => t === 'BOOLEAN' || t === 'INTEGER' || t === 'NULL'
const article = (t: ColType) => (t === 'INTEGER' ? 'an INTEGER' : `a ${t}`)

/**
 * Turns a parsed query into a plan that does exactly what the SQL says, in the order it says it:
 * join the tables left to right by comparing every pair, then filter, group, sort and cut, and run
 * each subquery again for every row that needs it.
 * It's correct and slow. Making it fast is the optimizer's job.
 */
export function bind(query: Query, catalog: Catalog): BoundQuery {
  return new Binder(catalog).query(query, null, new Map())
}

/** What a WITH name stands for, and the WITH names it can see itself. */
interface Common {
  query: Query
  columns: string[] | null
  visible: Commons
}
type Commons = ReadonlyMap<string, Common>

class Binder {
  catalog: Catalog
  /** Every alias handed out so far. Column ids start with their alias, so aliases can't repeat, even in different subqueries. */
  aliases = new Set<string>()
  computed = 0

  constructor(catalog: Catalog) {
    this.catalog = catalog
  }

  uniqueAlias(wanted: string) {
    let alias = wanted
    for (let n = 2; this.aliases.has(alias); n++) alias = `${wanted}_${n}`
    this.aliases.add(alias)
    return alias
  }
  /** A made-up owner for computed columns. */
  owner() {
    return `#${++this.computed}`
  }

  query(q: Query, parent: Scope | null, commons: Commons): BoundQuery {
    if (q.with.length) {
      const extended = new Map(commons)
      for (const { name, columns, query, pos } of q.with) {
        if (q.with.filter((w) => w.name === name).length > 1) throw new SqlError(`WITH defines ${name} twice.`, pos)
        extended.set(name, { query, columns, visible: new Map(extended) })
      }
      commons = extended
    }
    if (q.body.kind === 'select') return this.select(q.body, q, parent, commons)

    const { plan, output } = this.compound(q.body, parent, commons)
    const ids = schema(plan)
    const keys = q.orderBy.map(({ expr, desc }): SortKey => {
      const at = expr.kind === 'lit' && expr.type === 'INTEGER' ? (expr.value as number) - 1
        : expr.kind === 'col' && !expr.table ? output.findIndex((c) => c.name.toLowerCase() === expr.name) : -1
      if (!output[at]) {
        const names = output.map((c) => c.name).join(', ')
        throw new SqlError(`After ${(q.body as Compound).op}, you can only sort by a column of the result: ${names}, or its position.`, expr.kind === 'col' ? expr.pos : null)
      }
      return { expr: { kind: 'col', id: ids[at], name: output[at].name, type: output[at].type }, desc }
    })
    return { plan: cut(keys.length ? node({ op: 'sort', input: plan, keys }) : plan, q), output }
  }

  compound(body: Compound | Select, parent: Scope | null, commons: Commons): BoundQuery {
    if (body.kind === 'select') return this.select(body, NO_ORDER, parent, commons)
    const left = this.compound(body.left, parent, commons)
    const right = this.select(body.right, NO_ORDER, parent, commons)
    const [a, b] = [left.output.length, right.output.length]
    if (a !== b) throw new SqlError(`${body.op} needs the same number of columns on both sides, but the first has ${a} and the second has ${b}.`, body.pos)
    const output = left.output.map((c, i) => ({ name: c.name, type: common(c.type, right.output[i].type, `Column ${i + 1} of ${body.op}`) }))
    const owner = this.owner()
    const sides = { left: left.plan, right: right.plan, cols: output.map((_, i) => `${owner}.${i}`) }
    if (body.op === 'INTERSECT' || body.op === 'EXCEPT') {
      return { plan: node({ op: 'setOp', type: body.op === 'EXCEPT' ? 'except' : 'intersect', ...sides }), output }
    }
    const all = node({ op: 'append', ...sides })
    return { plan: body.op === 'UNION' ? node({ op: 'distinct', input: all }) : all, output }
  }

  select(select: Select, q: Pick<Query, 'orderBy' | 'limit' | 'offset'>, parent: Scope | null, commons: Commons): BoundQuery {
    const scope = new Scope(this, parent, commons)

    // FROM and JOIN
    let plan: Plan = select.from ? scope.add(select.from) : node({ op: 'single' })
    for (const join of select.joins) {
      const right = scope.add(join.ref)
      const on = splitAnd(join.on && condition(scope.bind(only(join.on, 'ON')), 'ON'))
      const later = on.filter(hasSubquery)
      if (later.length && join.type !== 'inner') {
        throw new SqlError(`Subqueries aren't supported in the ON of a ${join.type.toUpperCase()} JOIN. Join to the subquery instead.`, join.ref.pos)
      }
      const base = { op: 'join' as const, algo: 'nested' as const, on: joinAnd(on.filter((c) => !hasSubquery(c))), keys: [], residual: null }
      plan = join.type === 'right'
        ? node({ ...base, type: 'left', left: right, right: plan })
        : node({ ...base, type: join.type, left: plan, right })
      if (later.length) plan = this.filter(plan, joinAnd(later)!)
    }

    if (select.where) plan = this.filter(plan, condition(scope.bind(only(select.where, 'WHERE')), 'WHERE'))

    // SELECT list, with * expanded
    const items: { name: string; expr: Expr }[] = []
    const aliases = new Map<string, Expr>()
    for (const item of select.items) {
      if (item.kind === 'star') items.push(...scope.star(item.table, item.pos))
      else {
        const expr = scope.bind(item.expr)
        items.push({ name: item.alias ?? (item.expr.kind === 'col' ? item.expr.name : show(item.expr)), expr })
        if (item.alias) aliases.set(item.alias.toLowerCase(), expr)
      }
    }
    scope.outputs = aliases

    const byPosition = (e: Expr, clause: string): Expr | null => {
      if (e.kind !== 'lit' || e.type !== 'INTEGER') return null
      const item = items[(e.value as number) - 1]
      if (!item) throw new SqlError(`${clause} ${e.value} points past the end of the SELECT list, which has ${items.length} column${items.length === 1 ? '' : 's'}.`)
      return item.expr
    }
    const groupBy = select.groupBy.map((e) => only(byPosition(e, 'GROUP BY') ?? scope.bind(e), 'GROUP BY'))
    let having = select.having && condition(noWindows(scope.bind(select.having), 'HAVING'), 'HAVING')
    let orderBy: SortKey[] = q.orderBy.map(({ expr, desc }) => {
      const named = expr.kind === 'col' && !expr.table ? scope.outputs.get(expr.name) : undefined
      return { expr: byPosition(expr, 'ORDER BY') ?? named ?? scope.bind(expr), desc }
    })

    // GROUP BY and aggregates
    const aggregates = [...items.map((i) => i.expr), ...(having ? [having] : []), ...orderBy.map((o) => o.expr)].flatMap(findAggregates)
    if (groupBy.length || aggregates.length) {
      const owner = this.owner()
      const keys = [...new Map(groupBy.map((e) => [show(e), { id: e.kind === 'col' ? e.id : `${owner}.key.${show(e)}`, expr: e }])).values()]
      const aggs: AggSpec[] = [...new Map(aggregates.map((a) => [show(a), { id: `${owner}.agg.${show(a)}`, text: show(a), fn: a.fn, arg: a.arg, distinct: a.distinct }])).values()]
      const keyIds = new Map(keys.map((k) => [show(k.expr), k.id]))
      for (const k of keys) [k.expr, plan] = this.place(k.expr, plan)
      for (const a of aggs) if (a.arg) [a.arg, plan] = this.place(a.arg, plan)
      plan = node({ op: 'aggregate', input: plan, keys, aggs })

      const groupColumns = new Set(keys.map((k) => k.id))
      const lift = (e: Expr): Expr => {
        const id = keyIds.get(show(e)) ?? (e.kind === 'agg' ? `${owner}.agg.${show(e)}` : undefined)
        if (id) return { kind: 'col', id, name: show(e), type: e.type }
        if (e.kind === 'col') {
          throw new SqlError(`${e.name} has many values per group. Add it to GROUP BY, or wrap it in something like MAX(${e.name}).`, e.pos)
        }
        const stray = e.kind === 'sub' && e.bound!.outer.find((o) => !groupColumns.has(o.id))
        if (stray) throw new SqlError(`This subquery uses ${show(stray.expr)}, which has many values per group. Add it to GROUP BY.`, e.pos)
        return mapChildren(e, lift)
      }
      for (const item of items) item.expr = lift(item.expr)
      orderBy = orderBy.map((o) => ({ ...o, expr: lift(o.expr) }))
      if (having) having = lift(having)
      if (having) plan = this.filter(plan, having)
    } else if (having) {
      throw new SqlError('HAVING filters groups, so it needs GROUP BY or an aggregate. To filter rows, use WHERE.')
    }

    // Subqueries and window functions in what's left
    for (const item of items) [item.expr, plan] = this.place(item.expr, plan)
    for (const o of orderBy) [o.expr, plan] = this.place(o.expr, plan)
    const windows = new Windows(this)
    for (const item of items) item.expr = windows.lift(item.expr)
    for (const o of orderBy) o.expr = windows.lift(o.expr)
    plan = windows.over(plan)

    const owner = this.owner()
    const output = items.map((i) => ({ name: i.name, type: i.expr.type }))
    const project = (input: Plan): Plan => node({ op: 'project', input, items: items.map((item, i) => ({ id: `${owner}.${i}`, ...item })) })

    if (select.distinct) {
      plan = node({ op: 'distinct', input: project(plan) })
      if (orderBy.length) {
        const keys = orderBy.map(({ expr, desc }) => {
          const at = items.findIndex((i) => show(i.expr) === show(expr))
          if (at < 0) throw new SqlError(`With DISTINCT, you can only sort by columns in the SELECT list, and ${show(expr)} isn't there.`)
          return { expr: { kind: 'col', id: `${owner}.${at}`, name: items[at].name, type: expr.type } satisfies Expr, desc }
        })
        plan = node({ op: 'sort', input: plan, keys })
      }
      return { plan: cut(plan, q), output }
    }
    if (orderBy.length) plan = node({ op: 'sort', input: plan, keys: orderBy })
    return { plan: project(cut(plan, q)), output }
  }

  filter(input: Plan, condition: Expr): Plan {
    const [pred, plan] = this.place(condition, input)
    return node({ op: 'filter', input: plan, pred })
  }

  /** Give each subquery in an expression its own Apply below, and leave a column in its place. */
  place(e: Expr, plan: Plan): [Expr, Plan] {
    const visit = (x: Expr): Expr => {
      const y = mapChildren(x, visit)
      if (y.kind !== 'sub') return y
      const { id, plan: sub, outer } = y.bound!
      if (!schema(plan).includes(id)) {
        plan = node({ op: 'apply', input: plan, sub, id, mode: y.mode, arg: y.arg, outer, once: false, text: y.text })
      }
      return { kind: 'col', id, name: show(y), type: y.type }
    }
    const out = visit(e)
    return [out, plan]
  }
}

const NO_ORDER = { orderBy: [], limit: null, offset: 0 }

const cut = (input: Plan, q: Pick<Query, 'limit' | 'offset'>): Plan =>
  q.limit === null ? input : node({ op: 'limit', input, limit: q.limit, offset: q.offset })

/** Collects window functions, one operator for each different PARTITION BY and ORDER BY. */
class Windows {
  binder: Binder
  groups = new Map<string, { owner: string; partition: Expr[]; order: OrderItem[]; fns: Map<string, WindowSpec> }>()
  constructor(binder: Binder) {
    this.binder = binder
  }

  lift(e: Expr): Expr {
    if (e.kind !== 'win') return mapChildren(e, (c) => this.lift(c))
    const text = show(e)
    const over = show({ ...e, fn: '', args: [], frame: null })
    let group = this.groups.get(over)
    if (!group) this.groups.set(over, (group = { owner: this.binder.owner(), partition: e.partition, order: e.order, fns: new Map() }))
    const id = `${group.owner}.${text}`
    // Without a frame, the default is everything up to the current row and its ties, or the whole partition if there's no order.
    const frame: Frame = e.frame ?? { unit: 'range', start: { kind: 'unbounded', offset: -Infinity }, end: e.order.length ? { kind: 'current', offset: 0 } : { kind: 'unbounded', offset: Infinity } }
    group.fns.set(id, { id, text, fn: e.fn, args: e.args, frame })
    return { kind: 'col', id, name: text, type: e.type }
  }

  over(plan: Plan): Plan {
    for (const { partition, order, fns } of this.groups.values()) plan = node({ op: 'window', input: plan, partition, order, fns: [...fns.values()] })
    return plan
  }
}

interface Source {
  /** The name the query uses. */
  alias: string
  /** The name column ids use, which is unique across the whole statement. */
  unique: string
  /** What the alias stands for, for error messages. */
  of: string
  columns: { name: string; type: ColType }[]
}

class Scope {
  binder: Binder
  parent: Scope | null
  commons: Commons
  sources: Source[] = []
  /** SELECT aliases, once they're known. */
  outputs = new Map<string, Expr>()
  /** While a subquery is being bound: the columns of this scope that it uses. */
  captured: Map<string, Expr> | null = null

  constructor(binder: Binder, parent: Scope | null, commons: Commons) {
    this.binder = binder
    this.parent = parent
    this.commons = commons
  }

  add(ref: TableRef): Plan {
    if (this.sources.some((t) => t.alias === ref.alias)) {
      throw new SqlError(`Two tables are both called ${ref.alias}. Give one a different alias.`, ref.pos)
    }
    const unique = this.binder.uniqueAlias(ref.alias)
    const common = ref.table === null ? undefined : this.commons.get(ref.table)
    if (ref.query || common) {
      const { plan, output } = ref.query
        ? this.binder.query(ref.query, this.parent, this.commons)
        : this.binder.query(common!.query, null, common!.visible)
      if (common?.columns && common.columns.length !== output.length) {
        throw new SqlError(`${ref.table} names ${common.columns.length} columns, but its SELECT has ${output.length}.`, ref.pos)
      }
      const seen = new Map<string, number>()
      const columns = output.map((c, i) => {
        const name = (common?.columns?.[i] ?? c.name).toLowerCase()
        const repeat = seen.get(name) ?? 0
        seen.set(name, repeat + 1)
        return { name: repeat ? `${name}:${repeat}` : name, type: c.type }
      })
      this.sources.push({ alias: ref.alias, unique, of: ref.table ?? 'this subquery', columns })
      const ids = schema(plan)
      const items = columns.map((c, i) => ({ id: `${unique}.${c.name}`, name: c.name, expr: { kind: 'col', id: ids[i], name: output[i].name, type: c.type } satisfies Expr }))
      return node({ op: 'project', input: plan, items, as: unique })
    }

    const table = this.binder.catalog.tables.get(ref.table!)
    if (!table) {
      throw new SqlError(`There's no table called ${ref.table}.${suggest(ref.table!, [...this.binder.catalog.tables.keys(), ...this.commons.keys()])}`, ref.pos)
    }
    this.sources.push({ alias: ref.alias, unique, of: table.name, columns: table.columns })
    return node({ op: 'scan', table: table.name, alias: unique, cols: table.columns.map((c) => `${unique}.${c.name}`), filter: null })
  }

  star(alias: string | undefined, pos: number) {
    const from = alias ? this.sources.filter((t) => t.alias === alias) : this.sources
    if (!from.length) throw new SqlError(alias ? `There's no table called ${alias} in this query.` : '* needs a FROM to get its columns from.', pos)
    return from.flatMap(({ unique, columns }) =>
      columns.map((c): { name: string; expr: Expr } => ({ name: c.name, expr: { kind: 'col', id: `${unique}.${c.name}`, table: unique, name: c.name, type: c.type, pos } })),
    )
  }

  /** Find a column here, or say it isn't here with null. Mistakes that can't be fixed further out throw. */
  local(e: Extract<Expr, { kind: 'col' }>): Expr | null {
    const make = (s: Source, type: ColType): Expr => ({ ...e, table: s.unique, id: `${s.unique}.${e.name}`, type })
    if (e.table) {
      const owner = this.sources.find((t) => t.alias === e.table)
      if (!owner) return null
      const column = owner.columns.find((c) => c.name === e.name)
      if (!column) throw new SqlError(`${owner.of} has no column called ${e.name}.${suggest(e.name, owner.columns.map((c) => c.name))}`, e.namePos)
      return make(owner, column.type)
    }
    const owners = this.sources.filter((t) => t.columns.some((c) => c.name === e.name))
    if (owners.length > 1) {
      throw new SqlError(`${e.name} is in more than one table. Write ${owners.map((o) => `${o.alias}.${e.name}`).join(' or ')}.`, e.pos)
    }
    if (owners.length) return make(owners[0], owners[0].columns.find((c) => c.name === e.name)!.type)
    return this.outputs.get(e.name) ?? null
  }

  column(e: Extract<Expr, { kind: 'col' }>): Expr {
    const here = this.local(e)
    if (here) return here
    for (let scope = this.parent; scope; scope = scope.parent) {
      const found = scope.local(e)
      if (found?.kind !== 'col') continue
      scope.captured!.set(found.id, found)
      return { kind: 'outer', id: found.id, name: e.name, type: found.type }
    }

    const scopes: Scope[] = []
    for (let s: Scope | null = this; s; s = s.parent) scopes.push(s)
    const sources = scopes.flatMap((s) => s.sources)
    if (e.table) {
      const renamed = sources.find((t) => t.of === e.table)
      const hint = renamed ? ` ${e.table} is called ${renamed.alias} here.` : suggest(e.table, sources.map((t) => t.alias))
      throw new SqlError(`There's no table called ${e.table} in this query.${hint}`, e.pos)
    }
    const known = [...sources.flatMap((t) => t.columns.map((c) => c.name)), ...this.outputs.keys()]
    throw new SqlError(`No table here has a column called ${e.name}.${suggest(e.name, known)}`, e.pos)
  }

  subquery(e: Subquery): Expr {
    const before = this.captured
    this.captured = new Map()
    const { plan, output } = this.binder.query(e.query, this, this.commons)
    const outer = [...this.captured].map(([id, expr]) => ({ id, expr }))
    this.captured = before
    if (e.mode !== 'exists' && output.length !== 1) {
      throw new SqlError(`A subquery used ${e.mode === 'in' ? 'with IN' : 'as a value'} has to return one column, but this one returns ${output.length}.`, e.pos)
    }
    if (e.mode === 'in') comparable(e.arg!, { kind: 'col', id: '', name: output[0].name, type: output[0].type }, e.pos)
    const type = e.mode === 'scalar' ? output[0].type : 'BOOLEAN'
    return { ...e, type, bound: { id: `${this.binder.owner()}.value`, plan, outer } }
  }

  /** Resolve names and work out the type of every part of an expression. */
  bind(raw: Expr): Expr {
    if (raw.kind === 'col') return this.column(raw)
    const e = mapChildren(raw, (c) => this.bind(c))
    switch (e.kind) {
      case 'lit': case 'col': case 'outer': return e
      case 'sub': return this.subquery(e)
      case 'win': return bindWindow(e)
      case 'neg': {
        if (!isNumber(e.arg.type)) throw new SqlError(`Can't negate ${show(e.arg)}, because it's ${article(e.arg.type)}.`)
        if (e.arg.kind === 'lit' && e.arg.value !== null) return { ...e.arg, value: 0 - (e.arg.value as number) }
        return { ...e, type: e.arg.type }
      }
      case 'bin': return bindBinary(e)
      case 'not': return { ...e, arg: condition(e.arg, 'NOT'), type: 'BOOLEAN' }
      case 'isnull': return { ...e, type: 'BOOLEAN' }
      case 'in':
        for (const item of e.list) comparable(e.arg, item)
        return { ...e, type: 'BOOLEAN' }
      case 'like':
        for (const side of [e.arg, e.pattern]) {
          if (side.type !== 'TEXT' && side.type !== 'NULL') throw new SqlError(`LIKE compares text, but ${show(side)} is ${article(side.type)}.`)
        }
        return { ...e, type: 'BOOLEAN' }
      case 'case': {
        for (const w of e.whens) condition(w.when, 'WHEN')
        const type = [...e.whens.map((w) => w.then), ...(e.otherwise ? [e.otherwise] : [])].map((x) => x.type).reduce((a, b) => common(a, b, 'CASE'))
        return { ...e, type }
      }
      case 'cast':
        if (e.arg.type === 'TEXT' && e.type !== 'TEXT') throw new SqlError(`CAST from TEXT to ${e.type} isn't supported.`)
        if (e.arg.type === 'REAL' && e.type === 'TEXT') throw new SqlError("CAST from REAL to TEXT isn't supported.")
        return e
      case 'agg': {
        if (e.arg && findAggregates(e.arg).length) throw new SqlError(`${e.fn} can't contain another aggregate.`, e.pos)
        if (e.arg) noWindows(e.arg, e.fn)
        return { ...e, type: aggregateType(e.fn, e.arg, e.pos) }
      }
      case 'func': return bindFunction(e)
    }
  }
}

function aggregateType(fn: string, arg: Expr | null, pos?: number): ColType {
  if ((fn === 'SUM' || fn === 'AVG') && !isNumber(arg!.type)) {
    throw new SqlError(`${fn} needs numbers, but ${show(arg!)} is ${article(arg!.type)}.`, pos)
  }
  return fn === 'COUNT' ? 'INTEGER' : fn === 'AVG' ? 'REAL' : arg!.type
}

const WINDOW_ARGS: Record<string, [number, number]> = { ROW_NUMBER: [0, 0], RANK: [0, 0], DENSE_RANK: [0, 0], NTILE: [1, 1], LAG: [1, 3], LEAD: [1, 3], FIRST_VALUE: [1, 1], LAST_VALUE: [1, 1] }

function bindWindow(e: Extract<Expr, { kind: 'win' }>): Expr {
  if (some(e, (x) => x.kind === 'win' && x !== e)) throw new SqlError("A window function can't contain another one.", e.pos)
  const { fn, args, pos } = e
  const range = WINDOW_ARGS[fn]
  if (!range) {
    if (!['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'].includes(fn)) throw new SqlError(`${fn} can't be used with OVER.`, pos)
    return { ...e, type: aggregateType(fn, args[0] ?? null, pos) }
  }
  if (args.length < range[0] || args.length > range[1]) {
    throw new SqlError(`${fn} takes ${range[0] === range[1] ? range[0] : `${range[0]} to ${range[1]}`} value${range[1] === 1 ? '' : 's'}, not ${args.length}.`, pos)
  }
  if (!e.order.length && fn !== 'FIRST_VALUE' && fn !== 'LAST_VALUE') throw new SqlError(`${fn} needs an ORDER BY inside OVER, or the answer would be random.`, pos)
  const step = fn === 'NTILE' ? args[0] : args[1]
  if (step && range[0] !== 0 && !(step.kind === 'lit' && step.type === 'INTEGER' && (step.value as number) >= (fn === 'NTILE' ? 1 : 0))) {
    throw new SqlError(`${fn} needs a whole number here, not ${show(step)}.`, pos)
  }
  if (fn === 'LAG' || fn === 'LEAD') return { ...e, type: args[2] ? common(args[0].type, args[2].type, fn) : args[0].type }
  return { ...e, type: args.length && fn !== 'NTILE' ? args[0].type : 'INTEGER' }
}

function bindBinary(e: Extract<Expr, { kind: 'bin' }>): Expr {
  const { left, right, op, pos } = e
  switch (op) {
    case 'AND': case 'OR':
      return { ...e, left: condition(left, op), right: condition(right, op), type: 'BOOLEAN' }
    case '=': case '<>': case '<': case '<=': case '>': case '>=':
      comparable(left, right, pos)
      return { ...e, type: 'BOOLEAN' }
    case '||':
      for (const side of [left, right]) {
        if (!['TEXT', 'INTEGER', 'NULL'].includes(side.type)) throw new SqlError(`|| joins text, but ${show(side)} is ${article(side.type)}.`, pos)
      }
      return { ...e, type: 'TEXT' }
    default: {
      for (const side of [left, right]) {
        if (!isNumber(side.type)) throw new SqlError(`${op} needs numbers, but ${show(side)} is ${article(side.type)}.`, pos)
      }
      const type = common(left.type, right.type, op)
      if (op === '%' && type === 'REAL') throw new SqlError('% works on whole numbers only.', pos)
      return { ...e, type }
    }
  }
}

function bindFunction(e: Extract<Expr, { kind: 'func' }>): Expr {
  if (e.name === 'COALESCE') {
    if (e.args.length < 2) throw new SqlError('COALESCE needs at least two values.', e.pos)
    return { ...e, type: e.args.map((a) => a.type).reduce((a, b) => common(a, b, 'COALESCE')) }
  }
  const fn = Object.hasOwn(FUNCTIONS, e.name) ? FUNCTIONS[e.name] : undefined
  if (!fn) {
    const known = [...Object.keys(FUNCTIONS), 'COALESCE', 'IFNULL', 'NULLIF', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', ...Object.keys(WINDOW_ARGS)]
    throw new SqlError(`There's no function called ${e.name}.${suggest(e.name, known) || ` Available: ${known.join(', ')}.`}`, e.pos)
  }
  const required = fn.args.filter((a) => !a.endsWith('?')).length
  if (e.args.length < required || e.args.length > fn.args.length) {
    throw new SqlError(`${e.name} takes ${required === fn.args.length ? required : `${required} or ${fn.args.length}`} value${fn.args.length === 1 ? '' : 's'}, not ${e.args.length}.`, e.pos)
  }
  e.args.forEach((arg, i) => {
    const want = fn.args[i].replace('?', '')
    const ok = arg.type === 'NULL' || (want === 'number' ? isNumber(arg.type) : arg.type === want)
    if (!ok) throw new SqlError(`${e.name} needs ${want === 'number' ? 'a number' : article(want as ColType)} here, but ${show(arg)} is ${article(arg.type)}.`, e.pos)
  })
  return { ...e, type: fn.type === 'same' ? e.args[0].type : fn.type }
}

function common(a: ColType, b: ColType, where: string): ColType {
  if (a === b || b === 'NULL') return a
  if (a === 'NULL') return b
  if (isCondition(a) && isCondition(b)) return 'INTEGER' // TRUE is 1 and FALSE is 0
  if (a !== 'TEXT' && b !== 'TEXT') return 'REAL'
  throw new SqlError(`${where} mixes ${a} and ${b}. Every value has to be the same type.`)
}

function comparable(left: Expr, right: Expr, pos?: number) {
  const family = (t: ColType) => (t === 'TEXT' ? 'text' : t === 'NULL' ? null : 'number')
  const [a, b] = [family(left.type), family(right.type)]
  if (a && b && a !== b) {
    throw new SqlError(`Can't compare ${show(left)} (${left.type}) with ${show(right)} (${right.type}).`, pos ?? null)
  }
}

function condition(e: Expr, where: string): Expr {
  if (!isCondition(e.type)) throw new SqlError(`${where} needs something that's true or false, but ${show(e)} is ${article(e.type)}.`)
  return e
}

const hasSubquery = (e: Expr) => some(e, (x) => x.kind === 'sub')

function findAggregates(e: Expr): Extract<Expr, { kind: 'agg' }>[] {
  return e.kind === 'agg' ? [e] : children(e).flatMap(findAggregates)
}

/** Clauses that run before grouping can't use anything that needs groups or windows. */
function only(e: Expr, clause: string): Expr {
  noWindows(e, clause)
  const [agg] = findAggregates(e)
  if (agg) {
    const hint = clause === 'WHERE' ? ' WHERE runs before grouping. Use HAVING instead.' : ''
    throw new SqlError(`${agg.fn} can't be used in ${clause}.${hint}`, agg.pos)
  }
  return e
}

function noWindows(e: Expr, clause: string): Expr {
  if (e.kind === 'win') {
    throw new SqlError(`${e.fn} OVER can't be used in ${clause}, because windows are worked out later. Put this query in FROM (…) and filter outside it.`, e.pos)
  }
  for (const c of children(e)) noWindows(c, clause)
  return e
}

function suggest(wrong: string, options: string[]) {
  const best = options
    .map((o) => [o, editDistance(wrong.toLowerCase(), o.toLowerCase())] as const)
    .sort((a, b) => a[1] - b[1])[0]
  return best && best[1] <= Math.max(1, Math.floor(wrong.length / 3)) ? ` Did you mean ${best[0]}?` : ''
}

function editDistance(a: string, b: string) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = row
  }
  return prev[b.length]
}
