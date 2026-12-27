import { SqlError } from './ast.ts'
import { closest, plainName, written } from './names.ts'
import type { Body, Check, ColType, Compound, Expr, Frame, JoinClause, OrderItem, Query, Select, Statement, Subquery, TableRef, Values, View } from './ast.ts'
import { Catalog } from './catalog.ts'
import type { Table } from './catalog.ts'
import { addTime, missing } from './dialect.ts'
import { FUNCTIONS } from './functions.ts'
import { children, columnsOf, joinAnd, mapChildren, show, some, splitAnd } from './expr.ts'
import { ROW, node, ownerOf, schema } from './plan.ts'
import type { AggSpec, Plan, SortKey, SubPlan, WindowSpec } from './plan.ts'

export interface OutputColumn {
  name: string
  type: ColType
}

export interface BoundQuery {
  plan: Plan
  output: OutputColumn[]
}

/** TRUE counts as 1 and FALSE as 0. */
const isNumber = (t: ColType) => t !== 'TEXT'
const isCondition = (t: ColType) => t === 'BOOLEAN' || t === 'INTEGER' || t === 'NULL'
const article = (t: ColType) => (t === 'INTEGER' ? 'an INTEGER' : `a ${t}`)

/**
 * Turns a parsed query into a plan that does exactly what the SQL says, in the order it says it:
 * join the tables left to right by comparing every pair, then filter, group, sort and cut, and run
 * each subquery again for every row that needs it.
 * It's correct and slow. Making it fast is the optimizer's job.
 */
export function bind(query: Query, catalog: Catalog, warnings: string[] = []): BoundQuery {
  return new Binder(catalog, warnings).query(query, null, new Map())
}

/** The plan for a statement that changes the rows of a table. */
export function bindWrite(s: Extract<Statement, { kind: 'insert' | 'update' | 'delete' }>, catalog: Catalog, warnings: string[] = []): Plan {
  return new Binder(catalog, warnings).write(s)
}

/** The rules of a table, ready to be tried on its rows. */
export function bindChecks(checks: Check[], table: Table): Expr[] {
  const scope = new Scope(new Binder(new Catalog()), null, new Map())
  scope.sources.push({ alias: table.name, unique: table.name, of: table.name, columns: table.columns })
  return checks.map((c) => {
    const e = condition(only(scope.bind(c.expr), 'CHECK'), 'CHECK')
    if (hasSubquery(e)) throw new SqlError("CHECK can't use a subquery.")
    return e
  })
}
/** The value a column gets when an INSERT doesn't mention it. */
export function bindDefault(e: Expr, column: Table['columns'][number]): Expr {
  const bound = new Scope(new Binder(new Catalog()), null, new Map()).bind(e)
  return storable(adapt(bound, column.type), column, 'its DEFAULT', 0)
}

/** What a WITH name stands for, and the WITH names it can see itself. */
interface Common {
  query: Query
  columns: string[] | null
  visible: Commons
  recursive: boolean
  /** Set while the recursive half of this very query is being bound: a reference means the rows of the last round. */
  working?: { key: string; output: OutputColumn[]; uses: number }
}
type Commons = ReadonlyMap<string, Common>

class Binder {
  catalog: Catalog
  /** Every alias handed out so far. Column ids start with their alias, so aliases can't repeat, even in different subqueries. */
  aliases = new Set<string>()
  computed = 0

  /** Notes for the reader on things that work, but often not the way people expect. */
  warnings: string[]

  constructor(catalog: Catalog, warnings: string[] = []) {
    this.catalog = catalog
    this.warnings = warnings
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

  /** `self` is set for a WITH RECURSIVE query, which may mention its own name. */
  query(q: Query, parent: Scope | null, commons: Commons, self?: { name: string; columns: string[] | null }): BoundQuery {
    if (q.with.length) {
      const extended = new Map(commons)
      for (const { name, columns, query, recursive, pos } of q.with) {
        if (q.with.filter((w) => w.name === name).length > 1) throw new SqlError(`WITH defines ${name} twice.`, pos)
        extended.set(name, { query, columns, recursive, visible: new Map(extended) })
      }
      commons = extended
    }
    if (q.body.kind === 'select') return this.select(q.body, q, parent, commons)

    const { plan, output } = self && q.body.kind === 'compound' && mentions(q.body.right, self.name)
      ? this.recursive(q.body, self, commons)
      : this.body(q.body, parent, commons)
    const ids = schema(plan)
    const keys = q.orderBy.map(({ expr, desc, nulls }): SortKey => {
      const at = expr.kind === 'lit' && expr.type === 'INTEGER' ? (expr.value as number) - 1
        : expr.kind === 'col' && !expr.table ? output.findIndex((c) => c.name.toLowerCase() === expr.name) : -1
      if (!output[at]) {
        const names = output.map((c) => c.name).join(', ')
        throw new SqlError(`After ${q.body.kind === 'compound' ? q.body.op : 'VALUES'}, you can only sort by a column of the result: ${names}, or its position.`, expr.kind === 'col' ? expr.pos : null)
      }
      return { expr: { kind: 'col', id: ids[at], name: output[at].name, type: output[at].type }, desc, nulls }
    })
    return { plan: cut(keys.length ? node({ op: 'sort', input: plan, keys }) : plan, q), output }
  }

  body(body: Body, parent: Scope | null, commons: Commons): BoundQuery {
    if (body.kind === 'select') return this.select(body, NO_ORDER, parent, commons)
    if (body.kind === 'values') return this.values(body, parent, commons)
    const left = this.body(body.left, parent, commons)
    const right = this.body(body.right, parent, commons)
    const output = sameShape(left.output, right.output, body)
    const sides = { left: left.plan, right: right.plan, cols: this.columns(output) }
    if (body.op === 'INTERSECT' || body.op === 'EXCEPT') {
      return { plan: node({ op: 'setOp', type: body.op === 'EXCEPT' ? 'except' : 'intersect', ...sides }), output }
    }
    const all = node({ op: 'append', ...sides })
    return { plan: body.op === 'UNION' ? node({ op: 'distinct', input: all }) : all, output }
  }

  /** Fresh ids for the columns of a result. */
  columns(output: OutputColumn[]) {
    const owner = this.owner()
    return output.map((_, i) => `${owner}.${i}`)
  }

  values(body: Values, parent: Scope | null, commons: Commons): BoundQuery {
    const scope = new Scope(this, parent, commons)
    const rows = body.rows.map((row) => row.map((e) => {
      const bound = only(scope.bind(e), 'VALUES')
      if (hasSubquery(bound)) throw new SqlError("Subqueries aren't supported inside VALUES. Use SELECT instead.", body.pos)
      return bound
    }))
    const output = rows[0].map((_, i) => ({ name: `column${i + 1}`, type: rows.map((r) => r[i].type).reduce((a, b) => common(a, b, `Column ${i + 1} of VALUES`)) }))
    return { plan: node({ op: 'values', cols: this.columns(output), rows }), output }
  }

  /** `base UNION ALL step`, where the step reads the rows of the round before it. */
  recursive(body: Compound, self: { name: string; columns: string[] | null }, commons: Commons): BoundQuery {
    if (body.op !== 'UNION' && body.op !== 'UNION ALL') throw new SqlError(`A recursive query joins its two halves with UNION or UNION ALL, not ${body.op}.`, body.pos)
    const base = this.body(body.left, null, commons)
    const key = this.owner()
    const named = base.output.map((c, i) => ({ ...c, name: self.columns?.[i] ?? c.name }))
    const working = { key, output: named, uses: 0 }
    const step = this.body(body.right, null, new Map([...commons, [self.name, { ...commons.get(self.name)!, working }]]))
    if (working.uses !== 1) throw new SqlError(`The second half of a recursive query has to read ${self.name} exactly once, and this one reads it ${working.uses} times.`, body.pos)
    const output = sameShape(base.output, step.output, body)
    return { plan: node({ op: 'recursive', base: base.plan, step: step.plan, cols: this.columns(output), key, name: self.name, distinct: body.op === 'UNION' }), output }
  }

  write(s: Extract<Statement, { kind: 'insert' | 'update' | 'delete' }>): Plan {
    const table = this.catalog.find(s.table)
    if (!table && this.catalog.view(s.table)) throw new SqlError(`${s.table} is a view, and only tables can be changed. Change the table behind it.`, s.pos)
    if (!table) throw unknown(`There's no table called ${s.table}.`, s.table, [...this.catalog.tables.keys()], s.pos)
    const position = (name: string, pos: number) => {
      const exact = table.columns.findIndex((c) => c.name === name)
      const at = exact >= 0 ? exact : table.columns.findIndex((c) => c.name === plainName(name))
      if (at < 0) throw unknown(`${table.name} has no column called ${name}.`, name, table.columns.map((c) => c.name), pos)
      return at
    }
    const owner = this.owner()

    if (s.kind === 'insert') {
      const targets = s.columns ? s.columns.map((c) => position(c.name, c.pos)) : table.columns.map((_, i) => i)
      // '5' in quotes is fine for a column of numbers, as long as every row has something that reads as one.
      const { body } = s.source
      const source: Query = body.kind !== 'values' ? s.source
        : { ...s.source, body: { ...body, rows: body.rows.map((row) => row.map((e, i) => {
          const column = table.columns[targets[i]]
          if (!column) return e
          return e.kind === 'col' && e.name === 'default' && !e.table && !e.quoted ? (column.default ?? { kind: 'lit', value: null, type: 'NULL' }) : adapt(e, column.type)
        })) } }
      const { plan, output } = this.query(source, null, new Map())
      const twice = s.columns?.find((c, i) => s.columns!.findIndex((d) => d.name === c.name) < i)
      if (twice) throw new SqlError(`${twice.name} is listed twice.`, twice.pos)
      if (output.length !== targets.length) {
        throw new SqlError(`${s.columns ? 'The column list has' : `${table.name} has`} ${targets.length} column${targets.length === 1 ? '' : 's'}, but each new row has ${output.length} value${output.length === 1 ? '' : 's'}.`, s.pos)
      }
      const ids = schema(plan)
      const items = table.columns.map((c, i) => {
        const from = targets.indexOf(i)
        if (from >= 0) this.rounds(output[from].type, c)
        const expr: Expr = from < 0 ? (c.default ? bindDefault(c.default, c) : { kind: 'lit', value: null, type: 'NULL' }) : { kind: 'col', id: ids[from], name: output[from].name, type: output[from].type }
        return { id: `${owner}.${i}`, name: c.name, expr: storable(expr, c, output[from]?.name ?? c.name, s.pos) }
      })
      return node({ op: 'write', type: 'insert', table: table.name, input: node({ op: 'project', input: plan, items }), columns: table.columns.map((c) => c.name) })
    }

    const scope = new Scope(this, null, new Map())
    let plan = scope.add({ table: s.table, query: null, alias: s.alias, pos: s.pos })
    const row = `${schema(plan)[0].split('.')[0]}.${ROW}`
    if (plan.op === 'scan') plan = { ...plan, cols: [row, ...plan.cols] }
    for (const join of s.joins) plan = this.join(plan, join, scope)
    const values = s.kind === 'update'
      ? s.set.map(({ column, value, pos }) => ({ column: table.columns[position(column, pos)], expr: only(scope.bind(value), 'SET'), pos }))
      : []
    if (s.where) plan = this.filter(plan, condition(scope.bind(only(s.where, 'WHERE')), 'WHERE'))
    const items = [{ id: `${owner}.row`, name: ROW, expr: { kind: 'col', id: row, name: ROW, type: 'INTEGER' } as Expr }]
    for (const [i, v] of values.entries()) {
      if (values.findIndex((w) => w.column === v.column) < i) throw new SqlError(`${v.column.name} is set twice.`, v.pos)
      let expr: Expr
      ;[expr, plan] = this.place(v.expr, plan)
      this.rounds(expr.type, v.column)
      items.push({ id: `${owner}.${i}`, name: v.column.name, expr: storable(adapt(expr, v.column.type), v.column, show(v.expr), v.pos) })
    }
    return node({ op: 'write', type: s.kind, table: table.name, input: node({ op: 'project', input: plan, items }), columns: values.map((v) => v.column.name) })
  }

  rounds(from: ColType, column: Table['columns'][number]) {
    if (from === 'REAL' && column.type === 'INTEGER') this.warnings.push(`${column.name} holds whole numbers, so the new values are rounded.`)
  }

  select(select: Select, q: Pick<Query, 'orderBy' | 'limit' | 'offset'>, parent: Scope | null, commons: Commons): BoundQuery {
    const scope = new Scope(this, parent, commons)

    // FROM and JOIN
    let plan: Plan = select.from ? scope.add(select.from) : node({ op: 'single' })
    for (const join of select.joins) plan = this.join(plan, join, scope)

    scope.later = new Set(select.items.flatMap((i) => (i.kind === 'expr' && i.alias ? [i.alias.toLowerCase()] : [])))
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
    let orderBy: SortKey[] = q.orderBy.map(({ expr, desc, nulls }) => {
      const named = expr.kind === 'col' && !expr.table ? scope.outputs.get(expr.name) : undefined
      return { expr: byPosition(expr, 'ORDER BY') ?? named ?? scope.bind(expr), desc, nulls }
    })

    // GROUP BY and aggregates
    if (groupBy.length) groupBy.push(...this.dependent(groupBy, [...items.map((i) => i.expr), ...(having ? [having] : []), ...orderBy.map((o) => o.expr)], scope))
    const aggregates = [...items.map((i) => i.expr), ...(having ? [having] : []), ...orderBy.map((o) => o.expr)].flatMap(findAggregates)
    if (groupBy.length || aggregates.length) {
      const owner = this.owner()
      const keys = [...new Map(groupBy.map((e) => [show(e), { id: e.kind === 'col' ? e.id : `${owner}.key.${show(e)}`, expr: e }])).values()]
      const aggs: AggSpec[] = [...new Map(aggregates.map((a) => [show(a), { id: `${owner}.agg.${show(a)}`, text: show(a), fn: a.fn, arg: a.arg, distinct: a.distinct, separator: a.separator, fraction: a.fraction, order: a.order }])).values()]
      const keyIds = new Map(keys.map((k) => [show(k.expr), k.id]))
      for (const k of keys) [k.expr, plan] = this.place(k.expr, plan)
      for (const a of aggs) {
        if (a.arg) [a.arg, plan] = this.place(a.arg, plan)
        a.order = a.order?.map((o) => ({ ...o, expr: noSubquery(o.expr, a.fn) }))
      }
      plan = node({ op: 'aggregate', input: plan, keys, aggs })

      const groupColumns = new Set(keys.map((k) => k.id))
      const lift = (e: Expr): Expr => {
        const id = keyIds.get(show(e)) ?? (e.kind === 'agg' ? `${owner}.agg.${show(e)}` : undefined)
        if (id) return { kind: 'col', id, name: show(e), type: e.type }
        if (e.kind === 'col') {
          throw new SqlError(`${e.name} has many values per group. Add it to GROUP BY, or wrap it in something like MAX(${e.name}).`, e.pos)
        }
        const grouped = (x: Expr) => keyIds.has(show(x)) || [...columnsOf(x)].every((c) => groupColumns.has(c))
        const stray = e.kind === 'sub' && e.bound!.outer.find((o) => !grouped(o.expr))
        if (stray) throw new SqlError(`This subquery uses ${show(stray.expr)}, which has many values per group. Add it to GROUP BY.`, e.pos)
        const lifted = mapChildren(e, lift)
        return lifted.kind === 'sub' ? { ...lifted, bound: { ...lifted.bound!, outer: lifted.bound!.outer.map((o) => ({ ...o, expr: lift(o.expr) })) } } : lifted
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
        const keys = orderBy.map(({ expr, desc, nulls }) => {
          const at = items.findIndex((i) => show(i.expr) === show(expr))
          if (at < 0) throw new SqlError(`With DISTINCT, you can only sort by columns in the SELECT list, and ${show(expr)} isn't there.`)
          return { expr: { kind: 'col', id: `${owner}.${at}`, name: items[at].name, type: expr.type } satisfies Expr, desc, nulls }
        })
        plan = node({ op: 'sort', input: plan, keys })
      }
      return { plan: cut(plan, q), output }
    }
    if (orderBy.length) plan = node({ op: 'sort', input: plan, keys: orderBy })
    return { plan: project(cut(plan, q)), output }
  }

  /** Columns that can only have one value for each group, because the group already names one row of their table by its primary key. */
  dependent(groupBy: Expr[], used: Expr[], scope: Scope): Expr[] {
    const grouped = new Set(groupBy.flatMap((e) => (e.kind === 'col' ? [e.id] : [])))
    const settled = new Set(scope.sources.flatMap((s) => {
      const key = this.catalog.tables.get(s.of)?.rules.keys.find((k) => k.primary)
      return key && s.table && key.columns.every((c) => grouped.has(`${s.unique}.${c}`)) ? [s.unique] : []
    }))
    if (!settled.size) return []
    const found = new Map<string, Expr>()
    const visit = (e: Expr) => {
      if (e.kind === 'agg') return
      if (e.kind === 'col' && !grouped.has(e.id) && settled.has(ownerOf(e.id))) found.set(e.id, e)
      if (e.kind === 'sub') for (const o of e.bound!.outer) visit(o.expr)
      children(e).forEach(visit)
    }
    used.forEach(visit)
    return [...found.values()]
  }

  join(plan: Plan, join: JoinClause, scope: Scope): Plan {
    const shared = join.using === 'natural' ? null : join.using
    const before = join.using ? scope.names() : []
    // Look the shared columns up on the left before the right side makes their names ambiguous.
    const lefts = new Map((shared ?? before).flatMap((name) => {
      const found = before.includes(name) ? scope.shared(name, join.ref.pos) : null
      if (!found && shared) throw new SqlError(`USING (${name}) needs that column on both sides, and it isn't on the left.`, join.ref.pos)
      return found ? [[name, found]] : []
    }))
    let right = scope.add(join.ref)
    const parts: Expr[] = []
    if (join.using) {
      const source = scope.sources.at(-1)!
      for (const [name, l] of lefts) {
        const column = source.columns.find((c) => c.name === name)
        if (!column && shared) throw new SqlError(`USING (${name}) needs that column on both sides, and ${source.of} doesn't have it.`, join.ref.pos)
        if (!column) continue
        const r: Expr = { kind: 'col', id: `${source.unique}.${name}`, table: source.unique, name, type: column.type }
        comparable(l, r, join.ref.pos)
        parts.push({ kind: 'bin', op: '=', left: l, right: r, type: 'BOOLEAN' })
        // From here on, the plain name means whichever side can't be missing.
        const value: Expr = join.type === 'right' ? r : join.type === 'full' ? { kind: 'func', name: 'COALESCE', args: [l, r], type: common(l.type, r.type, name) } : l
        const owners = scope.merged.get(name)?.owners ?? new Set(scope.sources.slice(0, -1).filter((s) => s.columns.some((c) => c.name === name)).map((s) => s.unique))
        scope.merged.set(name, { value, owners: owners.add(source.unique) })
      }
    } else parts.push(...splitAnd(join.on && condition(scope.bind(only(join.on, 'ON')), 'ON')))

    const plain = parts.filter((c) => !hasSubquery(c))
    const nested = parts.filter(hasSubquery)
    let later: Expr | null = null
    const pair: SubPlan[] = []
    if (join.type === 'inner') later = joinAnd(nested) // the same as a filter afterwards
    else {
      const [own, other] = [new Set(schema(right).map(ownerOf)), new Set(schema(plan).map(ownerOf))]
      for (const c of nested) {
        // Run each subquery on the one side it needs. Only when it needs both does it have to run for every pair.
        const needs = new Set(subqueriesIn(c).flatMap((s) => [...(s.arg ? columnsOf(s.arg) : []), ...s.bound!.outer.flatMap((o) => [...columnsOf(o.expr)])]).map(ownerOf))
        const fits = (side: Set<string>) => [...needs].every((o) => side.has(o))
        let e: Expr = c
        if (fits(own)) [e, right] = this.place(c, right)
        else if (fits(other)) [e, plan] = this.place(c, plan)
        else {
          const holder: Plan = node({ op: 'empty', cols: [] })
          let placed: Plan
          ;[e, placed] = this.place(c, holder)
          for (; placed.op === 'apply'; placed = placed.input) pair.unshift({ sub: placed.sub, id: placed.id, mode: placed.mode, arg: placed.arg, outer: placed.outer, text: placed.text })
        }
        plain.push(e)
      }
    }
    const base = { op: 'join' as const, algo: 'nested' as const, on: joinAnd(plain), keys: [], residual: null, ...(pair.length && { pair }) }
    const joined = join.type === 'right'
      ? node({ ...base, type: 'left', left: right, right: plan })
      : node({ ...base, type: join.type, left: plan, right })
    return later ? this.filter(joined, later) : joined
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
  /** True for a table itself, and not a subquery or a view. */
  table?: boolean
}

class Scope {
  binder: Binder
  parent: Scope | null
  commons: Commons
  sources: Source[] = []
  /** Names from the SELECT list that nothing can use yet, for a clearer message. */
  later = new Set<string>()
  /** SELECT aliases, once they're known. */
  outputs = new Map<string, Expr>()
  /** While a subquery is being bound: the columns of this scope that it uses. */
  captured: Map<string, Expr> | null = null
  /** Columns joined with USING. Their plain name means one value for the tables that were joined on it, not one each. */
  merged = new Map<string, { value: Expr; owners: Set<string> }>()

  constructor(binder: Binder, parent: Scope | null, commons: Commons) {
    this.binder = binder
    this.parent = parent
    this.commons = commons
  }

  names() {
    return [...new Set(this.sources.flatMap((s) => s.columns.map((c) => c.name)))]
  }
  shared(name: string, pos: number): Expr {
    return this.local({ kind: 'col', id: '', name, type: 'NULL', pos })!
  }

  add(ref: TableRef): Plan {
    if (this.sources.some((t) => t.alias === ref.alias)) {
      throw new SqlError(`Two tables are both called ${ref.alias}. Give each its own short name, such as ${ref.alias} a and ${ref.alias} b.`, ref.pos)
    }
    const unique = this.binder.uniqueAlias(plainName(ref.alias))
    const common = ref.table === null ? undefined : this.commons.get(ref.table)
    if (common?.working) {
      const { key, output } = common.working
      if (this.parent) throw new SqlError(`${ref.table} can't be used in a subquery inside its own definition. Join to it instead.`, ref.pos)
      common.working.uses++
      const columns = output.map((c) => ({ name: c.name.toLowerCase(), type: c.type }))
      this.sources.push({ alias: ref.alias, unique, of: ref.table!, columns })
      return node({ op: 'working', key, name: ref.table!, cols: columns.map((c) => `${unique}.${c.name}`) })
    }
    const view = ref.table === null || common ? undefined : this.binder.catalog.view(ref.table)
    const names = common?.columns ?? view?.columns ?? ref.columns
    if (ref.query || common || view) {
      const { plan, output } = ref.query ? this.binder.query(ref.query, this.parent, this.commons)
        : view ? this.view(view, ref.pos)
        : this.binder.query(common!.query, null, common!.recursive ? new Map([...common!.visible, [ref.table!, common!]]) : common!.visible, common!.recursive ? { name: ref.table!, columns: common!.columns } : undefined)
      if (names && names.length !== output.length) {
        throw new SqlError(`${ref.table ?? ref.alias} names ${names.length} columns, but its SELECT has ${output.length}.`, ref.pos)
      }
      const seen = new Map<string, number>()
      const columns = output.map((c, i) => {
        const name = (names?.[i] ?? c.name).toLowerCase()
        const repeat = seen.get(name) ?? 0
        seen.set(name, repeat + 1)
        return { name: repeat ? `${name}:${repeat}` : name, type: c.type }
      })
      this.sources.push({ alias: ref.alias, unique, of: ref.table ?? 'this subquery', columns })
      const ids = schema(plan)
      const items = columns.map((c, i) => ({ id: `${unique}.${c.name}`, name: c.name, expr: { kind: 'col', id: ids[i], name: output[i].name, type: c.type } satisfies Expr }))
      return node({ op: 'project', input: plan, items, as: unique })
    }

    const table = this.binder.catalog.find(ref.table!)
    if (!table) {
      if (/^(sqlite_(master|schema)|tables|columns|pg_tables)$/.test(ref.table!)) throw new SqlError('The tables here are listed further down the page, under Tables. SHOW TABLES names them too.', ref.pos)
      throw unknown(`There's no table called ${ref.table}.`, ref.table!, [...this.binder.catalog.tables.keys(), ...this.binder.catalog.views.keys(), ...this.commons.keys()], ref.pos)
    }
    this.sources.push({ alias: ref.alias === ref.table ? table.name : ref.alias, unique, of: table.name, columns: table.columns, table: true })
    return node({ op: 'scan', table: table.name, alias: unique, cols: table.columns.map((c) => `${unique}.${c.name}`), filter: null })
  }

  /** A view runs its query as if it were written right here. */
  view({ name, query }: View, pos: number): BoundQuery {
    try {
      return this.binder.query(query, null, new Map())
    } catch (error) {
      if (error instanceof SqlError) throw new SqlError(`The view ${name} doesn't work any more. ${error.message}`, pos)
      throw error
    }
  }

  star(alias: string | undefined, pos: number) {
    const from = alias ? this.sources.filter((t) => t.alias === alias) : this.sources
    if (!from.length) throw new SqlError(alias ? `There's no table called ${alias} in this query.` : '* needs a FROM to get its columns from.', pos)
    const done = new Set<string>()
    return from.flatMap(({ unique, columns }) =>
      columns.flatMap((c): { name: string; expr: Expr }[] => {
        // A plain * shows a column joined with USING once. `t.*` still shows the table's own.
        const found = alias ? undefined : this.merged.get(c.name)
        const merged = found?.owners.has(unique) ? found.value : undefined
        if (merged && done.has(c.name)) return []
        if (merged) done.add(c.name)
        return [{ name: c.name, expr: merged ?? { kind: 'col', id: `${unique}.${c.name}`, table: unique, name: c.name, type: c.type, pos } }]
      }),
    )
  }

  /** Find a column here, or say it isn't here with null. Mistakes that can't be fixed further out throw. */
  local(col: Extract<Expr, { kind: 'col' }>): Expr | null {
    // A name in quotes may be written the way it was before the table was loaded.
    const known = (name: string) => this.sources.some((t) => t.columns.some((c) => c.name === name))
    const e = {
      ...col,
      name: !known(col.name) && known(plainName(col.name)) ? plainName(col.name) : col.name,
      table: col.table && !this.sources.some((t) => t.alias === col.table) ? plainName(col.table) : col.table,
    }
    const make = (s: Source, type: ColType): Expr => ({ ...e, table: s.unique, id: `${s.unique}.${e.name}`, type })
    if (e.table) {
      const owner = this.sources.find((t) => t.alias === e.table)
      if (!owner) return null
      const column = owner.columns.find((c) => c.name === e.name)
      if (!column) throw unknown(`${owner.of} has no column called ${e.name}.`, e.name, owner.columns.map((c) => c.name), e.namePos)
      return make(owner, column.type)
    }
    const owners = this.sources.filter((t) => t.columns.some((c) => c.name === e.name))
    const merged = this.merged.get(e.name)
    if (merged && owners.every((o) => merged.owners.has(o.unique))) return merged.value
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
      if (!found) continue
      // Usually a plain column. A column merged by a FULL JOIN is worked out from two, so it goes by its text.
      const id = found.kind === 'col' ? found.id : `#outer.${show(found)}`
      scope.captured!.set(id, found)
      return { kind: 'outer', id, name: e.name, type: found.type }
    }

    const scopes: Scope[] = []
    for (let s: Scope | null = this; s; s = s.parent) scopes.push(s)
    const sources = scopes.flatMap((s) => s.sources)
    if (e.table) {
      const renamed = sources.find((t) => t.of === e.table)
      if (renamed) throw new SqlError(`There's no table called ${e.table} in this query. ${e.table} is called ${renamed.alias} here.`, e.pos, written(renamed.alias))
      const elsewhere = this.binder.catalog.find(e.table)
      if (elsewhere) throw new SqlError(`${e.table} isn't in this query yet. Add it with JOIN ${e.table} ON ….`, e.pos)
      throw unknown(`There's no table called ${e.table} in this query.`, e.table, sources.map((t) => t.alias), e.pos)
    }
    if (this.later.has(e.name)) {
      throw new SqlError(`${e.name} is a name from the SELECT list, which is worked out after this. Repeat the calculation here, or put the query in FROM (…) and filter outside it.`, e.pos)
    }
    const known = [...sources.flatMap((t) => t.columns.map((c) => c.name)), ...this.outputs.keys()]
    const none = sources.length ? `No table here has a column called ${e.name}.` : `There's no column called ${e.name}, because this query has no FROM.`
    // MySQL takes "Pune" as text. Everywhere else it's the name of a column, so say what to write.
    if (e.quoted && !closest(e.name, known)) throw new SqlError(`${none} If you mean the text, put it in single quotes: '${e.quoted}'.`, e.pos, `'${e.quoted.replaceAll("'", "''")}'`)
    const table = this.binder.catalog.find(e.name)
    if (table && !closest(e.name, known)) throw new SqlError(`${none} ${table.name} is a table, so it goes after FROM or JOIN.`, e.pos)
    throw unknown(none, e.name, known, e.pos)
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

  warn(e: Extract<Expr, { kind: 'bin' }>) {
    const { warnings } = this.binder
    const empty = (x: Expr) => x.kind === 'lit' && x.value === null
    if (['=', '<>', '<', '<=', '>', '>='].includes(e.op) && (empty(e.left) || empty(e.right))) {
      const other = empty(e.left) ? e.right : e.left
      if (!empty(other)) warnings.push(`\`${show(e)}\` is never true, because NULL means unknown. Write \`${show(other)} IS ${e.op === '<>' ? 'NOT ' : ''}NULL\`.`)
    }
    if (e.op === '/' && e.left.type === 'INTEGER' && e.right.type === 'INTEGER') {
      warnings.push(`\`${show(e)}\` divides two whole numbers, so the decimals are dropped: 7 / 2 is 3. Multiply by 1.0 first to keep them.`)
    }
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
        if (e.arg.kind === 'lit' && e.arg.value !== null) return { ...e.arg, value: 0 - (e.arg.value as number), type: asNumber(e.arg.type) }
        return { ...e, type: asNumber(e.arg.type) }
      }
      case 'bin': {
        this.warn(e)
        return bindBinary(e)
      }
      case 'not': return { ...e, arg: condition(e.arg, 'NOT'), type: 'BOOLEAN' }
      case 'isnull': return { ...e, type: 'BOOLEAN' }
      case 'in': return { ...e, list: e.list.map((item) => matching(e.arg, item, true)[1]), type: 'BOOLEAN' }
      case 'like': return { ...e, arg: asText(e.arg), pattern: asText(e.pattern), type: 'BOOLEAN' }
      case 'case': {
        for (const w of e.whens) condition(w.when, 'WHEN')
        const results = alike([...e.whens.map((w) => w.then), ...(e.otherwise ? [e.otherwise] : [])])
        const whens = e.whens.map((w, i) => ({ ...w, then: results[i] }))
        return { ...e, whens, otherwise: e.otherwise && results.at(-1)!, type: results.map((x) => x.type).reduce((a, b) => common(a, b, 'CASE')) }
      }
      case 'cast': return e
      case 'agg': {
        if (e.arg && findAggregates(e.arg).length) throw new SqlError(`${e.fn} can't contain another aggregate.`, e.pos)
        if (e.arg) noWindows(e.arg, e.fn)
        for (const o of e.order ?? []) only(o.expr, e.fn)
        return { ...e, arg: e.fn === 'GROUP_CONCAT' ? asText(e.arg!) : e.arg, type: aggregateType(e.fn, e.arg, e.pos) }
      }
      case 'func': return bindFunction(e)
    }
  }
}

const SPREAD = new Set(['STDDEV', 'STDDEV_POP', 'VARIANCE', 'VAR_POP', 'MEDIAN', 'PERCENTILE'])

function aggregateType(fn: string, arg: Expr | null, pos?: number): ColType {
  if ((fn === 'SUM' || fn === 'AVG' || SPREAD.has(fn)) && !isNumber(arg!.type)) {
    throw new SqlError(`${fn} needs numbers, but ${show(arg!)} is ${article(arg!.type)}.`, pos)
  }
  if (fn === 'COUNT') return 'INTEGER'
  return fn === 'AVG' || SPREAD.has(fn) ? 'REAL' : fn === 'GROUP_CONCAT' ? 'TEXT' : fn === 'SUM' ? asNumber(arg!.type) : arg!.type
}

const WINDOW_ARGS: Record<string, [number, number]> = { ROW_NUMBER: [0, 0], RANK: [0, 0], DENSE_RANK: [0, 0], NTILE: [1, 1], LAG: [1, 3], LEAD: [1, 3], FIRST_VALUE: [1, 1], LAST_VALUE: [1, 1], NTH_VALUE: [2, 2], PERCENT_RANK: [0, 0], CUME_DIST: [0, 0] }
const FROM_FRAME = new Set(['FIRST_VALUE', 'LAST_VALUE', 'NTH_VALUE'])

function bindWindow(e: Extract<Expr, { kind: 'win' }>): Expr {
  if (some(e, (x) => x.kind === 'win' && x !== e)) throw new SqlError("A window function can't contain another one.", e.pos)
  const { fn, args, pos, frame } = e
  const counted = frame ? [frame.start, frame.end].filter((f) => f.kind === 'preceding' || f.kind === 'following') : []
  if (frame && frame.unit !== 'range' && counted.some((f) => !Number.isInteger(f.offset))) throw new SqlError(`${frame.unit.toUpperCase()} counts whole ${frame.unit}, so it needs a whole number.`, pos)
  if (frame?.unit === 'range' && counted.length && (e.order.length !== 1 || !isNumber(e.order[0].expr.type))) {
    throw new SqlError('RANGE with a number needs exactly one ORDER BY column, and it has to be a number.', pos)
  }
  if (frame?.unit === 'groups' && !e.order.length) throw new SqlError('GROUPS needs an ORDER BY inside OVER.', pos)
  const range = WINDOW_ARGS[fn]
  if (!range) {
    if ((fn === 'MEDIAN' || fn === 'PERCENTILE') && (e.order.length || frame)) throw new SqlError(`${fn} can't be kept up to date row by row. Leave out ORDER BY inside OVER.`, pos)
    if (!['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'GROUP_CONCAT'].includes(fn) && !SPREAD.has(fn)) throw new SqlError(`${fn} can't be used with OVER.`, pos)
    return { ...e, args: fn === 'GROUP_CONCAT' ? [asText(args[0]), ...args.slice(1)] : args, type: aggregateType(fn, args[0] ?? null, pos) }
  }
  if (args.length < range[0] || args.length > range[1]) {
    throw new SqlError(`${fn} takes ${range[0] === range[1] ? range[0] : `${range[0]} to ${range[1]}`} value${range[1] === 1 ? '' : 's'}, not ${args.length}.`, pos)
  }
  if (!e.order.length && !FROM_FRAME.has(fn)) throw new SqlError(`${fn} needs an ORDER BY inside OVER, or the answer would be random.`, pos)
  const step = fn === 'NTILE' ? args[0] : args[1]
  if (step && range[0] !== 0 && !(step.kind === 'lit' && step.type === 'INTEGER' && (step.value as number) >= (fn === 'NTILE' || fn === 'NTH_VALUE' ? 1 : 0))) {
    throw new SqlError(`${fn} needs a whole number here, not ${show(step)}.`, pos)
  }
  if (fn === 'LAG' || fn === 'LEAD') return { ...e, type: args[2] ? common(args[0].type, args[2].type, fn) : args[0].type }
  return { ...e, type: fn === 'PERCENT_RANK' || fn === 'CUME_DIST' ? 'REAL' : args.length && fn !== 'NTILE' ? args[0].type : 'INTEGER' }
}

function bindBinary(e: Extract<Expr, { kind: 'bin' }>): Expr {
  const { left, right, op, pos } = e
  switch (op) {
    case 'AND': case 'OR':
      return { ...e, left: condition(left, op), right: condition(right, op), type: 'BOOLEAN' }
    case '=': case '<>': case '<': case '<=': case '>': case '>=': case 'IS': case 'IS NOT': {
      const [l, r] = matching(left, right, op !== '<' && op !== '<=' && op !== '>' && op !== '>=', pos)
      return { ...e, left: l, right: r, type: 'BOOLEAN' }
    }
    case '||': return { ...e, left: left.type === 'REAL' ? asText(left) : left, right: right.type === 'REAL' ? asText(right) : right, type: 'TEXT' }
    default: {
      // PostgreSQL counts in days: CURRENT_DATE - 7, or one date minus another.
      if ((op === '-' || op === '+') && isDate(left) && right.type === 'INTEGER') return bindFunction(addTime(left, right, { kind: 'lit', value: 'day', type: 'TEXT' }, op === '+' ? 1 : -1, pos) as Extract<Expr, { kind: 'func' }>)
      if (op === '-' && isDate(left) && (isDate(right) || right.type === 'TEXT')) return bindFunction({ kind: 'func', name: 'DATEDIFF', args: [{ kind: 'lit', value: 'day', type: 'TEXT' }, right, left], type: 'INTEGER', pos })
      for (const side of [left, right]) {
        if (isNumber(side.type)) continue
        const texts = left.type === 'TEXT' && right.type === 'TEXT'
        const hint = op === '+' && texts ? ' To join text, use ||.'
          : op === '-' && texts ? ' To count the days between two dates, use DATEDIFF(later, earlier).'
          : (op === '+' || op === '-') && side === left ? ` To move a date, write ${show(left)} ${op} INTERVAL 7 DAY.` : ''
        throw new SqlError(`${op} needs numbers, but ${show(side)} is ${article(side.type)}.${hint}`, pos)
      }
      const type = asNumber(common(left.type, right.type, op))
      if (op === '%' && type === 'REAL') return { kind: 'func', name: 'MOD', args: [left, right], type, pos }
      return { ...e, type }
    }
  }
}

function bindFunction(e: Extract<Expr, { kind: 'func' }>): Expr {
  if (e.name === 'COALESCE' || e.name === 'MIN' || e.name === 'MAX') {
    if (e.args.length < 2) throw new SqlError(`${e.name} needs at least two values.`, e.pos)
    const args = e.name === 'COALESCE' ? alike(e.args) : e.args
    return { ...e, args, type: args.map((a) => a.type).reduce((a, b) => common(a, b, e.name)) }
  }
  const fn = Object.hasOwn(FUNCTIONS, e.name) ? FUNCTIONS[e.name] : undefined
  if (!fn) {
    const known = [...Object.keys(FUNCTIONS), 'COALESCE', 'IFNULL', 'NULLIF', 'IIF', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'TOTAL', 'GROUP_CONCAT', 'MEDIAN', 'STDDEV', 'VARIANCE', ...Object.keys(WINDOW_ARGS)]
    const instead = missing(e.name)
    if (instead) throw new SqlError(instead, e.pos)
    throw unknown(`There's no function called ${e.name}.`, e.name, known, e.pos)
  }
  const required = fn.args.filter((a) => !a.endsWith('?')).length
  const most = fn.args.at(-1)?.endsWith('*') ? Infinity : fn.args.length
  if (e.args.length < required || e.args.length > most) {
    const range = required === most ? `${required}` : most === Infinity ? `at least ${required}` : `${required} ${most - required > 1 ? 'to' : 'or'} ${most}`
    throw new SqlError(`${e.name} takes ${range} value${range === '1' ? '' : 's'}, not ${e.args.length}.`, e.pos)
  }
  const args = e.args.map((arg, i) => {
    const want = (fn.args[i] ?? fn.args.at(-1)!).replace(/[?*]$/, '')
    if (want === 'TEXT') return asText(arg)
    if (arg.type === 'NULL' || (want === 'number' ? isNumber(arg.type) : arg.type === want)) return arg
    throw new SqlError(`${e.name} needs ${want === 'number' ? 'a number' : article(want as ColType)} here, but ${show(arg)} is ${article(arg.type)}.`, e.pos)
  })
  return { ...e, args, type: fn.type === 'same' ? asNumber(args[0].type) : fn.type }
}

/** Something that's known to be a date, and not just text that looks like one. */
const isDate = (e: Expr) => e.kind === 'func' && ['DATE', 'DATETIME', 'DATE_ADD', 'DATE_TRUNC', 'LAST_DAY'].includes(e.name)

const asNumber = (t: ColType): ColType => (t === 'BOOLEAN' ? 'INTEGER' : t)

function common(a: ColType, b: ColType, where: string): ColType {
  if (a === b || b === 'NULL') return a
  if (a === 'NULL') return b
  if (isCondition(a) && isCondition(b)) return 'INTEGER' // TRUE is 1 and FALSE is 0
  if (a !== 'TEXT' && b !== 'TEXT') return 'REAL'
  throw new SqlError(`${where} mixes ${a} and ${b}. Every value has to be the same type, so turn the numbers into text with CAST(… AS TEXT).`)
}

/** When some results are text and others are numbers, as in COALESCE(rider_id, 'none'), they all become text. */
const alike = (results: Expr[]) => (results.some((r) => r.type === 'TEXT') ? results.map(asText) : results)

/** A value written in quotes, such as '5', counts as the number it spells when a number is needed. */
function adapt(e: Expr, to: ColType): Expr {
  if (e.kind !== 'lit' || typeof e.value !== 'string' || to === 'TEXT' || to === 'NULL') return e
  if (/^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/.test(e.value)) {
    const n = Number(e.value)
    return { ...e, value: n, type: Number.isInteger(n) && to !== 'REAL' ? 'INTEGER' : 'REAL' }
  }
  return /^(t|true|f|false)$/i.test(e.value) ? { ...e, value: /^t/i.test(e.value) ? 1 : 0, type: 'BOOLEAN' } : e
}

/** Two values that are about to be compared, as the same kind of thing. `exact` means only equality matters. */
function matching(left: Expr, right: Expr, exact: boolean, pos?: number): [Expr, Expr] {
  let [l, r] = [adapt(left, right.type), adapt(right, left.type)]
  // A code such as 0042 is kept as text, and = 42 in any database compares it as text too.
  if (exact && l.type === 'TEXT' && r.kind === 'lit' && r.type === 'INTEGER') r = { ...r, value: String(r.value), type: 'TEXT' }
  if (exact && r.type === 'TEXT' && l.kind === 'lit' && l.type === 'INTEGER') l = { ...l, value: String(l.value), type: 'TEXT' }
  comparable(l, r, pos)
  return [l, r]
}

function comparable(left: Expr, right: Expr, pos?: number) {
  const family = (t: ColType) => (t === 'TEXT' ? 'text' : t === 'NULL' ? null : 'number')
  const [a, b] = [family(left.type), family(right.type)]
  if (a && b && a !== b) {
    const text = a === 'text' ? left : right
    const hint = text.kind === 'lit' ? '' : ` If ${show(text)} holds numbers, write CAST(${show(text)} AS REAL).`
    throw new SqlError(`Can't compare ${show(left)} (${left.type}) with ${show(right)} (${right.type}).${hint}`, pos ?? null)
  }
}

function condition(e: Expr, where: string): Expr {
  if (!isCondition(e.type)) throw new SqlError(`${where} needs something that's true or false, but ${show(e)} is ${article(e.type)}.`)
  return e
}

const subqueriesIn = (e: Expr): Subquery[] => [...(e.kind === 'sub' ? [e] : []), ...children(e).flatMap(subqueriesIn)]
const hasSubquery = (e: Expr) => some(e, (x) => x.kind === 'sub')
const asText = (e: Expr): Expr => (e.type === 'TEXT' || e.type === 'NULL' ? e : { kind: 'cast', arg: e, type: 'TEXT' })

function noSubquery(e: Expr, where: string): Expr {
  if (hasSubquery(e)) throw new SqlError(`Subqueries aren't supported in the ORDER BY of ${where}.`)
  return e
}

/** The columns of a UNION and its relatives: names from the first side, types that fit both. */
function sameShape(left: OutputColumn[], right: OutputColumn[], body: Compound): OutputColumn[] {
  const [a, b] = [left.length, right.length]
  if (a !== b) throw new SqlError(`${body.op} needs the same number of columns on both sides, but the first has ${a} and the second has ${b}.`, body.pos)
  return left.map((c, i) => ({ name: c.name, type: common(c.type, right[i].type, `Column ${i + 1} of ${body.op}`) }))
}

/** Whether a FROM clause reads a table called `name`. */
function mentions(body: Select | Values, name: string): boolean {
  if (body.kind === 'values') return false
  const reads = (q: Query): boolean => inBody(q.body)
  const inBody = (b: Body): boolean => (b.kind === 'compound' ? inBody(b.left) || mentions(b.right, name) : mentions(b, name))
  return [body.from, ...body.joins.map((j) => j.ref)].some((ref) => ref && (ref.table === name || (ref.query !== null && reads(ref.query))))
}

/** Checks that a value fits the column it's going into. */
function storable(e: Expr, column: Table['columns'][number], label: string, pos: number): Expr {
  if (column.type === 'TEXT') return asText(e)
  // The way PostgreSQL and MySQL do it
  if (column.type === 'INTEGER' && e.type === 'REAL') return { kind: 'cast', arg: { kind: 'func', name: 'ROUND', args: [e], type: 'REAL' }, type: 'INTEGER' }
  const fits = e.type === 'NULL' || e.type === column.type || (column.type === 'REAL' && isNumber(e.type)) || e.type === 'BOOLEAN'
  if (!fits) throw new SqlError(`${column.name} holds ${column.type}, but ${label} is ${article(e.type)}. Use CAST if you mean it.`, pos)
  return e
}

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

/** An error about a name that doesn't exist, with the one that's probably meant. */
function unknown(message: string, wrong: string, options: string[], pos: number | null = null) {
  const like = closest(wrong, options)
  return new SqlError(like ? `${message} Did you mean ${like}?` : message, pos, like && written(like))
}
