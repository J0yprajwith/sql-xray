import type { ColType, Expr, Row } from './ast.ts'
import { bind } from './binder.ts'
import type { OutputColumn } from './binder.ts'
import type { Catalog } from './catalog.ts'
import { Estimator, columnVsConstant } from './estimate.ts'
import type { Estimate } from './estimate.ts'
import { BudgetError, execute } from './executor.ts'
import type { NodeStats } from './executor.ts'
import { columnsOf, show, splitAnd } from './expr.ts'
import { optimize } from './optimizer.ts'
import type { RuleId, Step } from './optimizer.ts'
import { parse } from './parser.ts'
import { walk } from './plan.ts'
import type { Plan } from './plan.ts'

export { Catalog } from './catalog.ts'
export { SqlError } from './ast.ts'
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
  steps: TracedStep[]
  columns: OutputColumn[]
  rows: Row[]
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

/** Parse, plan and optimize a query, and run the plan at every stage to measure what each rule bought. */
export function analyze(sql: string, catalog: Catalog, options: Options = {}): Analysis {
  const { disabled, budget = 40_000_000, advise = true } = options
  const bound = bind(parse(sql), catalog)
  const est = new Estimator(catalog, bound.plan)
  let rows: Row[] = []

  const steps = optimize(bound.plan, catalog, disabled).map((step): TracedStep => {
    const estimates = est.estimate(step.plan)
    try {
      const run = execute(step.plan, catalog, budget)
      rows = run.rows
      return { ...step, estimates, stats: run.stats, work: run.work, moved: run.moved, stopped: false }
    } catch (error) {
      if (!(error instanceof BudgetError)) throw error
      return { ...step, estimates, stats: error.stats, work: error.work, moved: 0, stopped: true }
    }
  })
  const last = steps.at(-1)!
  return {
    steps,
    columns: bound.output,
    rows: last.stopped ? [] : rows,
    advice: advise ? adviseIndexes(sql, catalog, last, disabled, budget) : [],
    hints: findHiddenIndexes(steps[0].plan, catalog),
  }
}

/** Just the answer, through the fully optimized plan. */
export function query(sql: string, catalog: Catalog): { columns: OutputColumn[]; rows: Row[] } {
  const bound = bind(parse(sql), catalog)
  return { columns: bound.output, rows: execute(optimize(bound.plan, catalog).at(-1)!.plan, catalog).rows }
}

function conditionsOf(plan: Plan): Expr[] {
  return [...walk(plan)].flatMap((p) => (p.op === 'filter' ? splitAnd(p.pred) : p.op === 'join' ? splitAnd(p.on) : []))
}

/**
 * "What if there were an index on…?" Every column the query filters, joins or sorts on gets a trial index,
 * and the query is planned and run again. Only indexes that cut the measured work by 10% or more are reported.
 */
function adviseIndexes(sql: string, catalog: Catalog, current: TracedStep, disabled: ReadonlySet<RuleId> | undefined, budget: number): IndexAdvice[] {
  if (disabled?.has('index')) return []
  const { plan } = bind(parse(sql), catalog)
  const tables = new Map([...walk(plan)].flatMap((p) => (p.op === 'scan' ? [[p.alias, p.table]] : [])))
  const candidates = new Map<string, { table: string; column: string }>()
  const consider = (e: Expr) => {
    if (e.kind !== 'col') return
    const dot = e.id.indexOf('.')
    const table = tables.get(e.id.slice(0, dot))
    const column = e.id.slice(dot + 1)
    if (table && !catalog.findIndex(table, column)) candidates.set(`${table}.${column}`, { table, column })
  }
  for (const c of conditionsOf(plan)) {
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
