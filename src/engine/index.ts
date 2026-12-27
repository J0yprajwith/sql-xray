import type { ColType, Expr, Key, NewColumn, Row, Statement, Value } from './ast.ts'
import { SqlError } from './ast.ts'
import { bind, bindDefault, bindWrite } from './binder.ts'
import type { OutputColumn } from './binder.ts'
import type { Catalog, Change, Table } from './catalog.ts'
import { Estimator, columnVsConstant } from './estimate.ts'
import type { Estimate } from './estimate.ts'
import { BudgetError, execute } from './executor.ts'
import type { NodeStats } from './executor.ts'
import { columnsOf, compile, mapChildren, show, some, splitAnd } from './expr.ts'
import { closest, plainName, written } from './names.ts'
import { optimize } from './optimizer.ts'
import type { RuleId, Step } from './optimizer.ts'
import { parse, parseStatement } from './parser.ts'
import { walk } from './plan.ts'
import type { Plan } from './plan.ts'
import { hold, repeated } from './rules.ts'

export { Catalog } from './catalog.ts'
export type { Change } from './catalog.ts'
export { SqlError } from './ast.ts'
export { plainName, written } from './names.ts'
export { splitStatements } from './parser.ts'
export { RULES } from './optimizer.ts'
export type { RuleId } from './optimizer.ts'
export type { Plan } from './plan.ts'
export type { ColType, Row }

/** One stage of optimization, with its plan actually run. */
export interface TracedStep extends Step {
  estimates: Map<number, Estimate>
  stats: Map<number, NodeStats>
  work: number
  moved: number
  /** True when the plan was stopped because it passed the work budget. */
  stopped: boolean
}

export interface IndexAdvice {
  table: string
  column: string
  /** Measured work with this index added. */
  work: number
}

export interface Analysis {
  kind: 'query' | 'insert' | 'update' | 'delete'
  steps: TracedStep[]
  columns: OutputColumn[]
  /** The answer, up to `keep` rows of it. */
  rows: Row[]
  /** How many rows the answer has. */
  total: number
  /** Things in the query that work, but often not the way people expect. */
  warnings: string[]
  /** What an INSERT, UPDATE or DELETE would do. Pass it to Catalog.commit to do it. */
  change: Change | null
  /** Indexes that would make this query measurably cheaper, best first. */
  advice: IndexAdvice[]
  /** Places where an index exists but the way the condition is written hides it. */
  hints: string[]
}

export interface Options {
  disabled?: ReadonlySet<RuleId>
  /** Stop a plan after this many row operations. */
  budget?: number
  /** Hold on to this many rows of the answer. */
  keep?: number
  advise?: boolean
  /** Give up on a plan after about this many milliseconds. */
  patience?: number
  /** False to skip the table's rules, for a change that has been made already and is only being looked at. */
  hold?: boolean
}

type Definition = Exclude<Statement, { kind: 'query' | 'insert' | 'update' | 'delete' }>

/** Whether a statement only sets up tables, views or indexes, so there's no plan to look at. */
export function isDefinition(sql: string): boolean {
  return /^(create|drop|alter|describe)/.test(parseStatement(sql).kind)
}

/**
 * Parse, plan and optimize a query, and run the plan at every stage to measure what each rule bought.
 * Nothing in the catalog changes. A statement that writes hands back the change it wants to make.
 */
export function analyze(sql: string, catalog: Catalog, options: Options = {}): Analysis {
  const { disabled, budget = 40_000_000, keep = Infinity, advise = true, patience = Infinity } = options
  const warnings: string[] = []
  const statement = parseStatement(sql)
  if (statement.kind !== 'query' && statement.kind !== 'insert' && statement.kind !== 'update' && statement.kind !== 'delete') {
    throw new SqlError('This statement has no plan.')
  }
  const bound = statement.kind === 'query' ? bind(statement.query, catalog, warnings) : { plan: bindWrite(statement, catalog, warnings), output: [] }
  const est = new Estimator(catalog, bound.plan)
  let rows: Row[] = []
  let total = 0
  let change: Change | null = null

  const began = performance.now()
  const steps = optimize(bound.plan, catalog, disabled).map((step, i, all): TracedStep => {
    // The slow plans together get three turns, and the last one always has its own.
    const until = i === all.length - 1 ? performance.now() + patience : Math.min(performance.now() + patience, began + 3 * patience)
    est.learn(step.plan)
    const estimates = est.estimate(step.plan)
    try {
      const run = execute(step.plan, catalog, budget, keep, until)
      rows = run.rows
      total = run.total
      change = run.change
      return { ...step, estimates, stats: run.stats, work: run.work, moved: run.moved, stopped: false }
    } catch (error) {
      if (!(error instanceof BudgetError)) throw error
      return { ...step, estimates, stats: error.stats, work: error.work, moved: 0, stopped: true }
    }
  })
  const last = steps.at(-1)!
  if (change && !last.stopped && options.hold !== false) change = hold(change, catalog)
  return {
    kind: statement.kind,
    steps,
    columns: bound.output,
    rows: last.stopped ? [] : rows,
    total: last.stopped ? 0 : total,
    warnings: [...new Set(warnings)],
    change: last.stopped ? null : change,
    advice: advise ? adviseIndexes(bound.plan, catalog, last, disabled, budget, patience) : [],
    hints: findHiddenIndexes(bound.plan, catalog),
  }
}

/** Just the answer, through the fully optimized plan. */
export function query(sql: string, catalog: Catalog): { columns: OutputColumn[]; rows: Row[] } {
  const bound = bind(parse(sql), catalog)
  return { columns: bound.output, rows: execute(optimize(bound.plan, catalog).at(-1)!.plan, catalog).rows }
}

/** Run any statement and keep its effect. Returns a sentence on what happened. */
export function run(sql: string, catalog: Catalog, budget = Infinity): string {
  try {
    return carryOut(parseStatement(sql), catalog, budget)
  } catch (error) {
    if (!(error instanceof BudgetError)) throw error
    throw new SqlError(`This was stopped after ${budget.toLocaleString('en-US')} row operations, and nothing was changed. Add a filter or a join condition.`)
  }
}

/** The most rows a new table can start with. */
const LARGEST = 200_000

function carryOut(statement: Statement, catalog: Catalog, budget: number): string {
  switch (statement.kind) {
    case 'query': return rowsOf(execute(optimize(bind(statement.query, catalog).plan, catalog).at(-1)!.plan, catalog, budget, 0).total)
    case 'insert': case 'update': case 'delete': {
      const change = hold(execute(optimize(bindWrite(statement, catalog), catalog).at(-1)!.plan, catalog, budget).change!, catalog)
      catalog.commit(change)
      return describeChange(change)
    }
    default: return define(statement, catalog, budget)
  }
}

export function describeChange({ type, table, rows }: Change): string {
  const what = `${rows.length.toLocaleString('en-US')} row${rows.length === 1 ? '' : 's'}`
  return type === 'insert' ? `Added ${what} to ${table}.` : type === 'update' ? `Changed ${what} in ${table}.` : `Deleted ${what} from ${table}.`
}

const rowsOf = (n: number) => `${n.toLocaleString('en-US')} row${n === 1 ? '' : 's'}`

function define(s: Definition, catalog: Catalog, budget: number): string {
  /** The table a statement is about, by its own name or the way it was written before it was loaded. */
  const existing = (name: string, pos: number) => {
    const table = catalog.find(name)
    if (table) return table
    if (catalog.view(name)) throw new SqlError(`${name} is a view, not a table.`, pos)
    const like = closest(name, [...catalog.tables.keys()])
    throw new SqlError(`There's no table called ${name}.${like ? ` Did you mean ${like}?` : ''}`, pos, like && written(like))
  }
  const free = (raw: string, pos: number) => {
    const name = catalog.tables.has(raw) || catalog.views.has(raw) ? raw : plainName(raw)
    if (catalog.tables.has(name)) throw new SqlError(`There's already a table called ${name}.`, pos)
    if (catalog.views.has(name)) throw new SqlError(`There's already a view called ${name}.`, pos)
    return name
  }
  /** An index for each key, the way every database makes one. */
  const indexKeys = (table: string, keys: Key[]) => keys.forEach((k) => catalog.createIndex(table, k.columns[0]))
  const plainColumn = (c: NewColumn): NewColumn => ({ ...c, name: plainName(c.name) })
  const plainKey = (k: Key): Key => ({ ...k, columns: k.columns.map((c) => plainName(c)) })

  switch (s.kind) {
    case 'describe': {
      if (s.table === null) return `Tables: ${[...catalog.tables.keys()].map(written).join(', ') || 'none'}.${catalog.views.size ? ` Views: ${[...catalog.views.keys()].map(written).join(', ')}.` : ''}`
      const { name, columns, count } = existing(s.table, s.pos)
      return `${name} has ${rowsOf(count)} and these columns: ${columns.map((c) => `${written(c.name)} ${c.type}`).join(', ')}.`
    }
    case 'createTable': {
      if (s.ifNotExists && catalog.find(s.table)) return `${s.table} is already there, so nothing changed.`
      const name = free(s.table, s.pos)
      if (!s.source) {
        const columns = s.columns!.map(plainColumn)
        for (const c of columns) if (c.default) bindDefault(c.default, c)
        // INTEGER PRIMARY KEY numbers itself, as in SQLite.
        const primary = s.keys.find((k) => k.primary)
        for (const c of columns) if (c.type === 'INTEGER' && primary?.columns.length === 1 && plainName(primary.columns[0]) === c.name) c.auto = true
        const keys = s.keys.map(plainKey)
        catalog.addTable(name, columns, [], { keys, checks: s.checks })
        indexKeys(name, keys)
        return `Created ${name}. It's empty.`
      }
      const bound = bind(s.source, catalog)
      const { rows, total } = execute(optimize(bound.plan, catalog).at(-1)!.plan, catalog, budget, LARGEST)
      if (total > LARGEST) throw new SqlError(`That would make a table of ${rowsOf(total)}. The limit is ${LARGEST.toLocaleString('en-US')}, because it all has to fit in this page.`, s.pos)
      const names = bound.output.map((c, i) => plainName(c.name, `column${i + 1}`))
      const twice = names.find((n, i) => names.indexOf(n) < i)
      if (twice) throw new SqlError(`Two columns would be called ${twice}. Rename one with AS.`)
      const stored = (t: ColType) => (t === 'BOOLEAN' ? 'INTEGER' : t === 'NULL' ? 'TEXT' : t)
      catalog.addTable(name, bound.output.map((c, i) => ({ name: names[i], type: stored(c.type) })), rows)
      return `Created ${name} with ${rowsOf(rows.length)}.`
    }
    case 'dropTable':
      if (s.ifExists && !catalog.find(s.table)) return `There's no ${s.table}, so nothing changed.`
      return catalog.dropTable(existing(s.table, s.pos).name), `Dropped ${s.table}.`
    case 'alterTable': return alter(s, existing(s.table, s.pos), catalog, free, indexKeys)
    case 'createIndex': {
      const table = existing(s.table, s.pos)
      const column = table.columns.find((c) => c.name === s.column) ?? table.columns.find((c) => c.name === plainName(s.column))
      if (!column) throw new SqlError(`${table.name} has no column called ${s.column}.`, s.columnPos)
      if (s.unique) addKey(table, { columns: [column.name], primary: false })
      if (catalog.findIndex(table.name, column.name)) return `${table.name}.${column.name} already has an index.${s.unique ? ' Its values have to be unique from now on.' : ''}`
      return `Created ${catalog.createIndex(table.name, column.name).name}.${s.ignored.length ? ` It only covers ${column.name}, because an index has one column here.` : ''}`
    }
    case 'dropIndex':
      if (catalog.dropIndex(s.name)) return `Dropped ${s.name}.`
      if (s.ifExists) return `There's no ${s.name}, so nothing changed.`
      throw new SqlError(`There's no index called ${s.name}. Indexes are called idx_table_column.`, s.pos)
    case 'createView': {
      const before = catalog.view(s.view.name)
      if (before && !s.replace) throw new SqlError(`There's already a view called ${s.view.name}. CREATE OR REPLACE VIEW changes it.`, s.pos)
      const name = before?.name ?? free(s.view.name, s.pos)
      const { output } = bind(s.view.query, catalog)
      const named = s.view.columns?.length ?? output.length
      if (named !== output.length) throw new SqlError(`${name} names ${named} columns, but its SELECT has ${output.length}.`, s.pos)
      catalog.views.set(name, { ...s.view, name })
      return `Created the view ${name}. Use it like a table.`
    }
    case 'dropView': {
      const view = catalog.view(s.name)
      if (!view && s.ifExists) return `There's no ${s.name}, so nothing changed.`
      if (!view) throw new SqlError(`There's no view called ${s.name}.`, s.pos)
      return catalog.views.delete(view.name), `Dropped ${view.name}.`
    }
  }
}

function addKey(table: Table, key: Key) {
  const stray = key.columns.find((name) => !table.columns.some((c) => c.name === name))
  if (stray) throw new SqlError(`${table.name} has no column called ${stray}.`)
  if (key.primary && table.rules.keys.some((k) => k.primary)) throw new SqlError(`${table.name} already has a primary key.`)
  const twice = repeated(key, table, table.rows)
  if (twice) throw new SqlError(`This can't be ${key.primary ? 'the primary key' : 'unique'}, because two rows have ${twice}.`)
  table.rules = { ...table.rules, keys: [...table.rules.keys, key] }
}

function alter(s: Extract<Definition, { kind: 'alterTable' }>, table: Table, catalog: Catalog, free: (name: string, pos: number) => string, indexKeys: (table: string, keys: Key[]) => void): string {
  const { change } = s
  const names = table.columns.map((c) => c.name)
  const column = (name: string, pos: number) => {
    const found = [name, plainName(name)].find((n) => names.includes(n))
    if (!found) throw new SqlError(`${table.name} has no column called ${name}.`, pos)
    return found
  }
  switch (change.type) {
    case 'add': {
      const added = { ...change.column, name: plainName(change.column.name) }
      if (names.includes(added.name)) throw new SqlError(`${table.name} already has a column called ${added.name}.`, s.pos)
      const value: Value = added.default ? compile(bindDefault(added.default, added), new Map())([]) : null
      if (added.notNull && value === null && table.count) throw new SqlError(`${added.name} can't be NOT NULL without a DEFAULT, because the rows that are there would have no value.`, s.pos)
      const next = catalog.reshape(table, table.name, [...table.columns, added], [...names, { value }], { ...table.rules, checks: [...table.rules.checks, ...change.checks] })
      for (const key of change.keys) addKey(next, key)
      indexKeys(next.name, change.keys)
      return `Added ${added.name} to ${table.name}.`
    }
    case 'addKey': {
      const key = { ...change.key, columns: change.key.columns.map((c) => column(c, s.pos)) }
      addKey(table, key)
      indexKeys(table.name, [key])
      return `${key.columns.join(' and ')} ${key.primary ? `is now the primary key of ${table.name}` : `has to be unique in ${table.name} from now on`}.`
    }
    case 'drop': {
      const gone = column(change.column, change.pos)
      if (names.length === 1) throw new SqlError(`${gone} is the only column of ${table.name}. Use DROP TABLE to remove the table.`, change.pos)
      const uses = (e: Expr) => some(e, (x) => x.kind === 'col' && x.name === gone)
      const rules = { keys: table.rules.keys.filter((k) => !k.columns.includes(gone)), checks: table.rules.checks.filter((c) => !uses(c.expr)) }
      catalog.reshape(table, table.name, table.columns.filter((c) => c.name !== gone), names.filter((n) => n !== gone), rules)
      return `Dropped ${gone} from ${table.name}.`
    }
    case 'rename': {
      const to = free(change.to, s.pos)
      catalog.reshape(table, to, table.columns, names, table.rules)
      return `${table.name} is called ${to} now.`
    }
    case 'renameColumn': {
      const from = column(change.column, change.pos)
      const to = plainName(change.to)
      if (names.includes(to)) throw new SqlError(`${table.name} already has a column called ${to}.`, change.pos)
      const renamed = (e: Expr): Expr => (e.kind === 'col' && e.name === from ? { ...e, name: to } : mapChildren(e, renamed))
      const rules = {
        keys: table.rules.keys.map((k) => ({ ...k, columns: k.columns.map((c) => (c === from ? to : c)) })),
        checks: table.rules.checks.map((c) => ({ expr: renamed(c.expr), text: show(renamed(c.expr)) })),
      }
      catalog.reshape(table, table.name, table.columns.map((c) => (c.name === from ? { ...c, name: to } : c)), names, rules)
      return `${table.name}.${from} is called ${to} now.`
    }
  }
}

function conditionsOf(plan: Plan): Expr[] {
  return [...walk(plan)].flatMap((p) => (p.op === 'filter' ? splitAnd(p.pred) : p.op === 'join' ? splitAnd(p.on) : []))
}

const partsOf = (e: Expr): Expr[] => (e.kind === 'bin' && (e.op === 'OR' || e.op === 'AND') ? [...partsOf(e.left), ...partsOf(e.right)] : [e])

/**
 * "What if there were an index on…?" Every column the query filters, joins or sorts on gets a trial index,
 * and the query is planned and run again. Only indexes that cut the measured work by 10% or more are reported.
 */
function adviseIndexes(plan: Plan, catalog: Catalog, current: TracedStep, disabled: ReadonlySet<RuleId> | undefined, budget: number, patience: number): IndexAdvice[] {
  if (disabled?.has('index')) return []
  const tables = new Map([...walk(plan)].flatMap((p) => (p.op === 'scan' ? [[p.alias, p.table]] : [])))
  const candidates = new Map<string, { table: string; column: string }>()
  const consider = (e: Expr) => {
    if (e.kind !== 'col') return
    const dot = e.id.indexOf('.')
    const table = tables.get(e.id.slice(0, dot))
    const column = e.id.slice(dot + 1)
    if (table && !catalog.findIndex(table, column)) candidates.set(`${table}.${column}`, { table, column })
  }
  for (const c of conditionsOf(plan).flatMap(partsOf)) {
    const cmp = columnVsConstant(c)
    if (cmp && cmp.op !== '<>') consider(cmp.col)
    else if (c.kind === 'bin' && c.op === '=') [c.left, c.right].forEach(consider)
    else if (c.kind === 'in' && !c.negated) consider(c.arg)
  }
  for (const p of walk(plan)) if (p.op === 'sort') consider(p.keys[0].expr)
  const advice: IndexAdvice[] = []
  // A plan that isn't clearly cheaper won't be suggested, so there's no need to run it to the end.
  const enough = current.stopped ? budget : Math.ceil(current.work * 0.9)
  const until = performance.now() + patience
  for (const candidate of candidates.values()) {
    const trial = catalog.withIndexes([...catalog.indexes, candidate])
    try {
      const { work } = execute(optimize(plan, trial, disabled).at(-1)!.plan, trial, enough, 0, until)
      if (work < current.work * 0.9) advice.push({ ...candidate, work })
    } catch (error) {
      if (!(error instanceof BudgetError)) throw error
    }
  }
  return advice.sort((a, b) => a.work - b.work)
}

function findHiddenIndexes(plan: Plan, catalog: Catalog): string[] {
  const tables = new Map([...walk(plan)].flatMap((p) => (p.op === 'scan' ? [[p.alias, p.table]] : [])))
  const hints = new Set<string>()
  for (const c of conditionsOf(plan)) {
    const columns = [...columnsOf(c)]
    if (columns.length !== 1 || columnVsConstant(c)) continue
    const dot = columns[0].indexOf('.')
    const table = tables.get(columns[0].slice(0, dot))
    const column = columns[0].slice(dot + 1)
    if (!table || !catalog.findIndex(table, column)) continue
    if (c.kind === 'like') hints.add(`\`${show(c)}\` can't use the index on ${table}.${column}, because LIKE ignores upper and lower case and the index doesn't.`)
    else if (c.kind === 'bin' && ['=', '<', '<=', '>', '>='].includes(c.op)) {
      const wrapped = columnsOf(c.left).size ? c.left : c.right
      hints.add(`\`${show(wrapped)}\` hides the index on ${table}.${column}. The tree is sorted by ${column} itself, so compare the bare column with a value or a range.`)
    }
  }
  return [...hints]
}
