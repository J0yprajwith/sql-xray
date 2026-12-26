import type { CompareOp, Expr, Value } from './ast.ts'
import type { Catalog, ColumnStats } from './catalog.ts'
import { columnsOf, compile, joinAnd, splitAnd } from './expr.ts'
import type { Compiled } from './expr.ts'
import { inputs, walk } from './plan.ts'
import type { Plan } from './plan.ts'

export interface Estimate {
  rows: number
  /** Expected work of this operator alone, in the same unit the executor counts. */
  work: number
}

/** Used when there is nothing better to go on. */
const GUESS = { equal: 0.05, other: 1 / 3 }

const clamp = (n: number) => Math.min(1, Math.max(0, n))

/** `column <op> constant`, whichever way round it was written. */
export function columnVsConstant(e: Expr): { col: Extract<Expr, { kind: 'col' }>; op: CompareOp; constant: Expr } | null {
  if (e.kind !== 'bin') return null
  const flipped: Record<string, CompareOp> = { '=': '=', '<>': '<>', '<': '>', '<=': '>=', '>': '<', '>=': '<=' }
  if (!(e.op in flipped)) return null
  if (e.left.kind === 'col' && !columnsOf(e.right).size) return { col: e.left, op: e.op as CompareOp, constant: e.right }
  if (e.right.kind === 'col' && !columnsOf(e.left).size) return { col: e.right, op: flipped[e.op], constant: e.left }
  return null
}

/** Guesses how many rows each operator will produce and how much work it will do, from statistics alone. */
export class Estimator {
  catalog: Catalog
  /** alias → table */
  aliases = new Map<string, string>()
  /** Computed column id → the expression behind it. */
  computed = new Map<string, Expr>()

  constructor(catalog: Catalog, query: Plan) {
    this.catalog = catalog
    for (const p of walk(query)) {
      if (p.op === 'scan') this.aliases.set(p.alias, p.table)
      if (p.op === 'project') for (const i of p.items) this.computed.set(i.id, i.expr)
      if (p.op === 'aggregate') for (const k of p.keys) if (k.id.startsWith('#key.')) this.computed.set(k.id, k.expr)
    }
  }

  stats(columnId: string): ColumnStats | undefined {
    const dot = columnId.indexOf('.')
    const table = this.catalog.tables.get(this.aliases.get(columnId.slice(0, dot)) ?? '')
    return table?.stats.get(columnId.slice(dot + 1))
  }

  // ── selectivity: the fraction of rows a condition lets through ───

  selectivity(e: Expr | null): number {
    if (!e) return 1
    // Two bounds on one column form a range. Treating them as independent would badly overestimate it.
    const ranges = new Map<string, { stats: ColumnStats; lo: number; hi: number }>()
    let result = 1
    for (const part of splitAnd(e)) {
      const cmp = columnVsConstant(part)
      const stats = cmp && this.stats(cmp.col.id)
      const value = cmp && constantValue(cmp.constant)
      if (cmp && stats && value !== null && value !== undefined && cmp.op !== '=' && cmp.op !== '<>') {
        const range = ranges.get(cmp.col.id) ?? { stats, lo: 0, hi: 1 }
        const below = fractionBelow(stats, value)
        if (cmp.op[0] === '<') range.hi = Math.min(range.hi, below)
        else range.lo = Math.max(range.lo, below)
        ranges.set(cmp.col.id, range)
      } else result *= this.single(part)
    }
    for (const r of ranges.values()) result *= clamp(r.hi - r.lo) * (1 - r.stats.nullFraction)
    return clamp(result)
  }

  private single(e: Expr): number {
    if (e.kind === 'lit') return e.value ? 1 : 0
    if (e.kind === 'bin' && e.op === 'AND') return this.selectivity(e)
    if (e.kind === 'bin' && e.op === 'OR') {
      const [a, b] = [this.selectivity(e.left), this.selectivity(e.right)]
      return a + b - a * b
    }
    const cmp = columnVsConstant(e)
    if (cmp && (cmp.op === '=' || cmp.op === '<>')) {
      const stats = this.stats(cmp.col.id)
      const value = constantValue(cmp.constant)
      if (value === null) return 0
      if (stats && value !== undefined) {
        const equal = equalFraction(stats, value)
        return clamp(cmp.op === '=' ? equal : 1 - stats.nullFraction - equal)
      }
    }
    const columns = [...columnsOf(e)]
    if (columns.length === 1) {
      const stats = this.stats(columns[0])
      if (stats?.bounds.length) return sampled(e, columns[0], stats)
    }
    if (e.kind === 'bin' && e.op === '=') {
      const distinct = Math.max(this.distinct(e.left), this.distinct(e.right))
      return Number.isFinite(distinct) ? 1 / Math.max(1, distinct) : GUESS.equal
    }
    return e.kind === 'bin' && e.op === '<>' ? 1 - GUESS.equal : GUESS.other
  }

  /** How many different values an expression can take. Infinity means "no idea, assume all different". */
  distinct(e: Expr): number {
    if (e.kind === 'col') {
      const behind = this.computed.get(e.id)
      return behind ? this.distinct(behind) : this.stats(e.id)?.distinct ?? Infinity
    }
    const columns = [...columnsOf(e)]
    if (!columns.length) return 1
    if (columns.length > 1) return columns.reduce((n, id) => n * (this.stats(id)?.distinct ?? Infinity), 1)
    const stats = this.stats(columns[0])
    if (!stats?.bounds.length) return Infinity
    // SUBSTR(day, 1, 7) maps many days to one month. Trying it on the sampled values shows how many collapse.
    const f = compile(e, new Map([[columns[0], 0]]))
    const inputs = new Set(stats.bounds)
    const outputs = new Set([...inputs].map((v) => f([v])))
    return outputs.size < inputs.size * 0.7 ? outputs.size : stats.distinct
  }

  /** The same, for the rows that come out of `input`: a filter on the column itself leaves fewer values to see. */
  private distinctFrom(e: Expr, input: Plan): number {
    const all = this.distinct(e)
    const [column, ...others] = columnsOf(e)
    if (!column || others.length || !Number.isFinite(all)) return all
    const filters = [...walk(input)]
      .flatMap((p) => (p.op === 'filter' ? [p.pred] : p.op === 'indexScan' ? [p.cond, p.filter] : p.op === 'scan' || p.op === 'lookup' ? [p.filter] : []))
      .flatMap(splitAnd)
      .filter((f) => [...columnsOf(f)].join() === column)
    return filters.length ? Math.max(1, all * this.selectivity(joinAnd(filters))) : all
  }

  // ── whole plans ──────────────────────────────────────────────────

  tableRows(table: string) {
    return this.catalog.tables.get(table)!.rows.length
  }
  treeHeight(table: string, column: string) {
    return this.catalog.findIndex(table, column)?.tree.height ?? 1
  }

  estimate(plan: Plan): Map<number, Estimate> {
    const out = new Map<number, Estimate>()

    /** `share` is the part of the output a LIMIT above will actually ask for. */
    const visit = (p: Plan, share: number): number => {
      const done = (rows: number, work: number, streams = true) => {
        const s = streams ? share : 1
        out.set(p.uid, { rows: rows * share, work: work * s })
        return rows
      }
      switch (p.op) {
        case 'empty': return done(0, 0)
        case 'scan': {
          const n = this.tableRows(p.table)
          return done(atLeastOne(n * this.selectivity(p.filter), n), n)
        }
        case 'indexScan': {
          const n = this.tableRows(p.table)
          const entries = n * this.selectivity(p.cond)
          return done(atLeastOne(entries * this.selectivity(p.filter), n), entries + this.treeHeight(p.table, p.column))
        }
        case 'lookup': throw new Error('Lookups are estimated with their join')
        case 'filter': {
          const n = visit(p.input, share)
          return done(n * this.selectivity(p.pred), n)
        }
        case 'project': return done(visit(p.input, share), 0)
        case 'join': {
          const left = visit(p.left, share)
          if (p.algo === 'index' && p.right.op === 'lookup') {
            const inner = p.right
            const n = this.tableRows(inner.table)
            const cost = this.indexJoinCost(left, inner)
            const kept = cost.entries * this.selectivity(inner.filter)
            out.set(inner.uid, { rows: kept * share, work: cost.lookups * share })
            const rows = kept * this.selectivity(p.residual)
            return done(p.type === 'left' ? Math.max(rows, left) : Math.min(rows, left * n), left)
          }
          const right = visit(p.right, 1)
          const matches = left * right * this.selectivity(p.on)
          const rows = p.type === 'left' ? Math.max(matches, left) : matches
          if (p.algo === 'nested') return done(rows, left * right)
          const candidates = left * right * p.keys.reduce((s, k) => s * this.keySelectivity(k.left, k.right), 1)
          out.set(p.uid, { rows: rows * share, work: right + (left + candidates) * share })
          return rows
        }
        case 'aggregate': {
          const n = visit(p.input, 1)
          const groups = p.keys.length ? distinctAmong(n, p.keys.reduce((d, k) => d * this.distinctFrom(k.expr, p.input), 1)) : 1
          return done(groups, n, false)
        }
        case 'distinct': {
          const n = visit(p.input, share)
          const items = p.input.op === 'project' ? p.input.items : []
          return done(distinctAmong(n, items.reduce((d, i) => d * this.distinctFrom(i.expr, p.input), 1)), n)
        }
        case 'sort': {
          const n = visit(p.input, 1)
          return done(n, sortWork(n), false)
        }
        case 'topN': {
          const n = visit(p.input, 1)
          const keep = Math.min(n, p.limit + p.offset)
          // Most rows lose to the worst one kept, for one comparison. Later rows replace it less and less often.
          const replaced = keep ? keep * Math.log(Math.max(1, n / keep)) : 0
          return done(Math.max(0, keep - p.offset), n + (keep + replaced) * Math.log2(keep + 1) + sortWork(keep), false)
        }
        case 'limit': {
          const wanted = p.limit + p.offset
          const total = visit(p.input, 1)
          const part = total > 0 ? Math.min(1, wanted / total) : 1
          if (part < 1) for (const child of inputs(p)) visit(child, part * share)
          return done(Math.max(0, Math.min(total, wanted) - p.offset), 0)
        }
      }
    }
    visit(plan, 1)
    return out
  }

  keySelectivity(left: Expr, right: Expr) {
    return this.single({ kind: 'bin', op: '=', left, right, type: 'BOOLEAN' })
  }

  /** Cost of looking up `outer` keys, one at a time, in the inner table's index. */
  indexJoinCost(outer: number, inner: { alias: string; table: string; column: string; key: Expr }) {
    const col: Expr = { kind: 'col', id: `${inner.alias}.${inner.column}`, name: inner.column, type: 'NULL' }
    const entries = outer * this.tableRows(inner.table) * this.keySelectivity(inner.key, col)
    return { entries, lookups: outer * this.treeHeight(inner.table, inner.column) + entries }
  }

  total(plan: Plan): number {
    let sum = 0
    for (const e of this.estimate(plan).values()) sum += e.work
    return sum
  }
}

function atLeastOne(rows: number, tableRows: number) {
  return tableRows ? Math.max(1, rows) : 0
}

/** What a merge sort needs on average. */
function sortWork(n: number) {
  return n < 2 ? 0 : Math.max(n - 1, n * Math.log2(n) - 1.2 * n)
}

/** Expected number of different values when `n` rows draw from `d` possible ones (Cardenas' formula). */
function distinctAmong(n: number, d: number) {
  if (!Number.isFinite(d) || n === 0) return n
  return Math.min(n, d * (1 - (1 - 1 / Math.max(1, d)) ** n))
}

function constantValue(e: Expr): Value | undefined {
  try {
    return compile(e, new Map())([])
  } catch {
    return undefined
  }
}

function equalFraction(s: ColumnStats, value: Value) {
  const known = s.common.get(value)
  if (known !== undefined) return known
  const covered = [...s.common.values()].reduce((a, b) => a + b, 0)
  const others = s.distinct - s.common.size
  return others > 0 ? Math.max(0, 1 - s.nullFraction - covered) / others : 0
}

/** Where a value falls in the histogram, from 0 (below everything) to 1 (above everything). */
function fractionBelow(s: ColumnStats, value: Exclude<Value, null>) {
  const { bounds } = s
  if (!bounds.length || value <= bounds[0]) return 0
  const last = bounds.length - 1
  if (value > bounds[last]) return 1
  let lo = 0
  let hi = last
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (bounds[mid] < value) lo = mid
    else hi = mid
  }
  // Inside a bucket, assume values are spread evenly. For text that can't be measured, take the middle.
  const [a, b, v] = [position(bounds[lo]), position(bounds[hi]), position(value)]
  const inside = b > a ? clamp((v - a) / (b - a)) : 0.5
  return (lo + (Number.isNaN(inside) ? 0.5 : inside)) / last
}

/** A value's place on a number line. ISO dates have one too, even though they're stored as text. */
function position(v: Exclude<Value, null>) {
  if (typeof v === 'number') return v
  return /^\d{4}-\d\d-\d\d$/.test(v) ? Date.parse(v) : NaN
}

/** Any other condition on one column: try it on the values the statistics remember. */
function sampled(e: Expr, column: string, s: ColumnStats) {
  let test: Compiled
  try {
    test = compile(e, new Map([[column, 0]]))
  } catch {
    return GUESS.other
  }
  let hit = 0
  let covered = 0
  for (const [value, fraction] of s.common) {
    covered += fraction
    if (test([value])) hit += fraction
  }
  const rest = Math.max(0, 1 - s.nullFraction - covered)
  const others = s.bounds.filter((b) => !s.common.has(b))
  if (others.length && rest > 0) {
    const matching = others.filter((b) => test([b])).length
    hit += rest * Math.max(matching / others.length, 0.5 / others.length)
  }
  if (test([null])) hit += s.nullFraction
  return clamp(hit)
}
