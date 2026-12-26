import type { ColType, Expr, Row, Statement } from './ast.ts'
import { SqlError } from './ast.ts'
import { bind, bindWrite } from './binder.ts'
import type { OutputColumn } from './binder.ts'
import type { Catalog, Change } from './catalog.ts'
import { Estimator, columnVsConstant } from './estimate.ts'
import type { Estimate } from './estimate.ts'
import { BudgetError, execute } from './executor.ts'
import type { NodeStats } from './executor.ts'
import { columnsOf, show, splitAnd } from './expr.ts'
import { plainName } from './names.ts'
import { optimize } from './optimizer.ts'
import type { RuleId, Step } from './optimizer.ts'
import { parse, parseStatement } from './parser.ts'
import { walk } from './plan.ts'
import type { Plan } from './plan.ts'

export { Catalog } from './catalog.ts'
export type { Change } from './catalog.ts'
export { SqlError } from './ast.ts'
export { plainName, written } from './names.ts'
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
  rows: Row[]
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
  advise?: boolean
}

type Definition = Extract<Statement, { kind: 'createTable' | 'dropTable' | 'createIndex' | 'dropIndex' }>

/** Whether a statement only sets up tables or indexes, so there's no plan to look at. */
export function isDefinition(sql: string): boolean {
  return /^(create|drop)/.test(parseStatement(sql).kind)
}

/**
 * Parse, plan and optimize a query, and run the plan at every stage to measure what each rule bought.
 * Nothing in the catalog changes. A statement that writes hands back the change it wants to make.
 */
export function analyze(sql: string, catalog: Catalog, options: Options = {}): Analysis {
  const { disabled, budget = 40_000_000, advise = true } = options
  const statement = parseStatement(sql)
  if (statement.kind !== 'query' && statement.kind !== 'insert' && statement.kind !== 'update' && statement.kind !== 'delete') {
    throw new SqlError('This statement has no plan.')
  }
  const bound = statement.kind === 'query' ? bind(statement.query, catalog) : { plan: bindWrite(statement, catalog), output: [] }
  const est = new Estimator(catalog, bound.plan)
  let rows: Row[] = []
  let change: Change | null = null

  const steps = optimize(bound.plan, catalog, disabled).map((step): TracedStep => {
    est.learn(step.plan)
    const estimates = est.estimate(step.plan)
    try {
      const run = execute(step.plan, catalog, budget)
      rows = run.rows
      change = run.change
      return { ...step, estimates, stats: run.stats, work: run.work, moved: run.moved, stopped: false }
    } catch (error) {
      if (!(error instanceof BudgetError)) throw error
      return { ...step, estimates, stats: error.stats, work: error.work, moved: 0, stopped: true }
    }
  })
  const last = steps.at(-1)!
  return {
    kind: statement.kind,
    steps,
    columns: bound.output,
    rows: last.stopped ? [] : rows,
    change: last.stopped ? null : change,
    advice: advise ? adviseIndexes(bound.plan, catalog, last, disabled, budget) : [],
    hints: findHiddenIndexes(bound.plan, catalog),
  }
}

/** Just the answer, through the fully optimized plan. */
export function query(sql: string, catalog: Catalog): { columns: OutputColumn[]; rows: Row[] } {
  const bound = bind(parse(sql), catalog)
  return { columns: bound.output, rows: execute(optimize(bound.plan, catalog).at(-1)!.plan, catalog).rows }
}

/** Run any statement and keep its effect. Returns a sentence on what happened. */
export function run(sql: string, catalog: Catalog): string {
  const statement = parseStatement(sql)
  switch (statement.kind) {
    case 'query': return `${query(sql, catalog).rows.length} rows`
    case 'insert': case 'update': case 'delete': {
      const { change } = execute(optimize(bindWrite(statement, catalog), catalog).at(-1)!.plan, catalog)
      catalog.commit(change!)
      return describeChange(change!)
    }
    default: return define(statement, catalog)
  }
}

export function describeChange({ type, table, rows }: Change): string {
  const what = `${rows.length.toLocaleString('en-US')} row${rows.length === 1 ? '' : 's'}`
  return type === 'insert' ? `Added ${what} to ${table}.` : type === 'update' ? `Changed ${what} in ${table}.` : `Deleted ${what} from ${table}.`
}

function define(statement: Definition, catalog: Catalog): string {
  const s = { ...statement }
  if ('table' in s && !catalog.tables.has(s.table)) s.table = plainName(s.table)
  if (s.kind === 'createIndex' && !catalog.tables.get(s.table)?.columns.some((c) => c.name === s.column)) s.column = plainName(s.column)
  switch (s.kind) {
    case 'createTable': {
      if (catalog.tables.has(s.table)) {
        if (s.ifNotExists) return `${s.table} is already there, so nothing changed.`
        throw new SqlError(`There's already a table called ${s.table}.`, s.pos)
      }
      if (!s.source) return catalog.addTable(s.table, s.columns!.map((c) => ({ ...c, name: plainName(c.name) })), []), `Created ${s.table}. It's empty.`
      const bound = bind(s.source, catalog)
      const { rows } = execute(optimize(bound.plan, catalog).at(-1)!.plan, catalog)
      const names = bound.output.map((c) => c.name.toLowerCase())
      const twice = names.find((n, i) => names.indexOf(n) < i)
      if (twice) throw new SqlError(`Two columns would be called ${twice}. Rename one with AS.`)
      const stored = (t: ColType) => (t === 'BOOLEAN' ? 'INTEGER' : t === 'NULL' ? 'TEXT' : t)
      catalog.addTable(s.table, bound.output.map((c, i) => ({ name: names[i], type: stored(c.type) })), rows)
      return `Created ${s.table} with ${rows.length.toLocaleString('en-US')} rows.`
    }
    case 'dropTable':
      if (!catalog.tables.has(s.table)) {
        if (s.ifExists) return `There's no ${s.table}, so nothing changed.`
        throw new SqlError(`There's no table called ${s.table}.`, s.pos)
      }
      return catalog.dropTable(s.table), `Dropped ${s.table}.`
    case 'createIndex': {
      const table = catalog.tables.get(s.table)
      if (!table) throw new SqlError(`There's no table called ${s.table}.`, s.pos)
      if (!table.columns.some((c) => c.name === s.column)) throw new SqlError(`${s.table} has no column called ${s.column}.`, s.columnPos)
      if (catalog.findIndex(s.table, s.column)) return `${s.table}.${s.column} already has an index.`
      return `Created ${catalog.createIndex(s.table, s.column).name}.`
    }
    case 'dropIndex':
      if (!catalog.dropIndex(s.name)) throw new SqlError(`There's no index called ${s.name}. Indexes are called idx_table_column.`, s.pos)
      return `Dropped ${s.name}.`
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
function adviseIndexes(plan: Plan, catalog: Catalog, current: TracedStep, disabled: ReadonlySet<RuleId> | undefined, budget: number): IndexAdvice[] {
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
  for (const candidate of candidates.values()) {
    const trial = catalog.withIndexes([...catalog.indexes, candidate])
    try {
      const { work } = execute(optimize(plan, trial, disabled).at(-1)!.plan, trial, budget)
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
