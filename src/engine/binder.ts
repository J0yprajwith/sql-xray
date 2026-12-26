import { SqlError } from './ast.ts'
import type { ColType, Expr, Select, TableRef } from './ast.ts'
import type { Catalog, Table } from './catalog.ts'
import { FUNCTIONS, children, mapChildren, show } from './expr.ts'
import { node } from './plan.ts'
import type { AggSpec, Plan, SortKey } from './plan.ts'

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
 * join the tables left to right by comparing every pair, then filter, group, sort and cut.
 * It's correct and slow. Making it fast is the optimizer's job.
 */
export function bind(select: Select, catalog: Catalog): BoundQuery {
  const scope = new Scope(catalog)

  let plan: Plan = scope.add(select.from)
  for (const join of select.joins) {
    const right = scope.add(join.ref)
    const on = join.on && condition(scope.bind(noAggregates(join.on, 'ON')), 'ON')
    plan = node({ op: 'join', type: join.type, algo: 'nested', left: plan, right, on, keys: [], residual: null })
  }
  if (select.where) {
    const pred = condition(scope.bind(noAggregates(select.where, 'WHERE')), 'WHERE')
    plan = node({ op: 'filter', input: plan, pred })
  }

  // SELECT list, with * expanded
  const items: { name: string; expr: Expr }[] = []
  for (const item of select.items) {
    if (item.kind === 'star') items.push(...scope.star(item.table, item.pos))
    else {
      const expr = scope.bind(item.expr)
      items.push({ name: item.alias ?? (item.expr.kind === 'col' ? item.expr.name : show(item.expr)), expr })
    }
  }
  scope.aliases = new Map(select.items.flatMap((s) => (s.kind === 'expr' && s.alias ? [[s.alias.toLowerCase(), scope.bind(s.expr)]] : [])))

  const byPosition = (e: Expr, clause: string): Expr | null => {
    if (e.kind !== 'lit' || e.type !== 'INTEGER') return null
    const item = items[(e.value as number) - 1]
    if (!item) throw new SqlError(`${clause} ${e.value} points past the end of the SELECT list, which has ${items.length} column${items.length === 1 ? '' : 's'}.`)
    return item.expr
  }
  const groupBy = select.groupBy.map((e) => byPosition(e, 'GROUP BY') ?? scope.bind(e))
  for (const g of groupBy) noAggregates(g, 'GROUP BY')
  let having = select.having && condition(scope.bind(select.having), 'HAVING')
  let orderBy: SortKey[] = select.orderBy.map(({ expr, desc }) => {
    const alias = expr.kind === 'col' && !expr.table ? scope.aliases.get(expr.name) : undefined
    return { expr: byPosition(expr, 'ORDER BY') ?? alias ?? scope.bind(expr), desc }
  })

  const aggregates = [...items.map((i) => i.expr), ...(having ? [having] : []), ...orderBy.map((o) => o.expr)].flatMap(findAggregates)
  if (groupBy.length || aggregates.length) {
    const keys = [...new Map(groupBy.map((e) => [show(e), { id: e.kind === 'col' ? e.id : `#key.${show(e)}`, expr: e }])).values()]
    const aggs: AggSpec[] = [...new Map(aggregates.map((a) => [show(a), { id: `#agg.${show(a)}`, fn: a.fn, arg: a.arg, distinct: a.distinct }])).values()]
    plan = node({ op: 'aggregate', input: plan, keys, aggs })

    const keyIds = new Map(keys.map((k) => [show(k.expr), k.id]))
    const lift = (e: Expr): Expr => {
      const id = keyIds.get(show(e)) ?? (e.kind === 'agg' ? `#agg.${show(e)}` : undefined)
      if (id) return { kind: 'col', id, name: show(e), type: e.type }
      if (e.kind === 'col') {
        throw new SqlError(`${e.name} has many values per group. Add it to GROUP BY, or wrap it in something like MAX(${e.name}).`, e.pos)
      }
      return mapChildren(e, lift)
    }
    for (const item of items) item.expr = lift(item.expr)
    having = having && lift(having)
    orderBy = orderBy.map((o) => ({ ...o, expr: lift(o.expr) }))
    if (having) plan = node({ op: 'filter', input: plan, pred: having })
  } else if (having) {
    throw new SqlError('HAVING filters groups, so it needs GROUP BY or an aggregate. To filter rows, use WHERE.')
  }

  const project = (input: Plan): Plan => node({ op: 'project', input, items: items.map((item, i) => ({ id: `#out.${i}`, ...item })) })
  const cut = (input: Plan): Plan =>
    select.limit === null ? input : node({ op: 'limit', input, limit: select.limit, offset: select.offset })

  if (select.distinct) {
    plan = node({ op: 'distinct', input: project(plan) })
    if (orderBy.length) {
      const keys = orderBy.map(({ expr, desc }) => {
        const at = items.findIndex((i) => show(i.expr) === show(expr))
        if (at < 0) throw new SqlError(`With DISTINCT, you can only sort by columns in the SELECT list, and ${show(expr)} isn't there.`)
        return { expr: { kind: 'col', id: `#out.${at}`, name: items[at].name, type: expr.type } satisfies Expr, desc }
      })
      plan = node({ op: 'sort', input: plan, keys })
    }
    plan = cut(plan)
  } else {
    if (orderBy.length) plan = node({ op: 'sort', input: plan, keys: orderBy })
    plan = project(cut(plan))
  }
  return { plan, output: items.map((i) => ({ name: i.name, type: i.expr.type })) }
}

class Scope {
  catalog: Catalog
  tables: { alias: string; table: Table }[] = []
  aliases = new Map<string, Expr>()

  constructor(catalog: Catalog) {
    this.catalog = catalog
  }

  add(ref: TableRef): Plan {
    const table = this.catalog.tables.get(ref.table)
    if (!table) throw new SqlError(`There's no table called ${ref.table}.${suggest(ref.table, [...this.catalog.tables.keys()])}`, ref.pos)
    if (this.tables.some((t) => t.alias === ref.alias)) {
      throw new SqlError(`Two tables are both called ${ref.alias}. Give one a different alias.`, ref.pos)
    }
    this.tables.push({ alias: ref.alias, table })
    return node({ op: 'scan', table: ref.table, alias: ref.alias, cols: table.columns.map((c) => `${ref.alias}.${c.name}`), filter: null })
  }

  star(alias: string | undefined, pos: number) {
    const from = alias ? this.tables.filter((t) => t.alias === alias) : this.tables
    if (!from.length) throw new SqlError(`There's no table called ${alias} in this query.`, pos)
    return from.flatMap(({ alias, table }) =>
      table.columns.map((c): { name: string; expr: Expr } => ({
        name: c.name, expr: { kind: 'col', id: `${alias}.${c.name}`, table: alias, name: c.name, type: c.type, pos },
      })),
    )
  }

  column(e: Extract<Expr, { kind: 'col' }>): Expr {
    if (e.table) {
      const owner = this.tables.find((t) => t.alias === e.table)
      if (!owner) {
        const renamed = this.tables.find((t) => t.table.name === e.table)
        const hint = renamed ? ` ${e.table} is called ${renamed.alias} here.` : suggest(e.table, this.tables.map((t) => t.alias))
        throw new SqlError(`There's no table called ${e.table} in this query.${hint}`, e.pos)
      }
      const column = owner.table.columns.find((c) => c.name === e.name)
      if (!column) throw new SqlError(`${owner.table.name} has no column called ${e.name}.${suggest(e.name, owner.table.columns.map((c) => c.name))}`, e.namePos)
      return { ...e, id: `${owner.alias}.${e.name}`, type: column.type }
    }
    const owners = this.tables.filter((t) => t.table.columns.some((c) => c.name === e.name))
    if (owners.length > 1) {
      throw new SqlError(`${e.name} is in more than one table. Write ${owners.map((o) => `${o.alias}.${e.name}`).join(' or ')}.`, e.pos)
    }
    if (!owners.length) {
      const alias = this.aliases.get(e.name)
      if (alias) return alias
      const known = this.tables.flatMap((t) => t.table.columns.map((c) => c.name))
      throw new SqlError(`No table here has a column called ${e.name}.${suggest(e.name, [...known, ...this.aliases.keys()])}`, e.pos)
    }
    const type = owners[0].table.columns.find((c) => c.name === e.name)!.type
    return { ...e, table: owners[0].alias, id: `${owners[0].alias}.${e.name}`, type }
  }

  /** Resolve names and work out the type of every part of an expression. */
  bind(raw: Expr): Expr {
    if (raw.kind === 'col') return this.column(raw)
    const e = mapChildren(raw, (c) => this.bind(c))
    switch (e.kind) {
      case 'lit': case 'col': return e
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
        if ((e.fn === 'SUM' || e.fn === 'AVG') && !isNumber(e.arg!.type)) {
          throw new SqlError(`${e.fn} needs numbers, but ${show(e.arg!)} is ${article(e.arg!.type)}.`, e.pos)
        }
        return { ...e, type: e.fn === 'COUNT' ? 'INTEGER' : e.fn === 'AVG' ? 'REAL' : e.arg!.type }
      }
      case 'func': return bindFunction(e)
    }
  }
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
    const known = [...Object.keys(FUNCTIONS), 'COALESCE', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX']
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
  if (isNumber(a) && isNumber(b)) return 'REAL'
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

function findAggregates(e: Expr): Extract<Expr, { kind: 'agg' }>[] {
  return e.kind === 'agg' ? [e] : children(e).flatMap(findAggregates)
}

function noAggregates(e: Expr, clause: string): Expr {
  const [agg] = findAggregates(e)
  if (agg) {
    const hint = clause === 'WHERE' ? ' WHERE runs before grouping. Use HAVING instead.' : ''
    throw new SqlError(`${agg.fn} can't be used in ${clause}.${hint}`, agg.pos)
  }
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

