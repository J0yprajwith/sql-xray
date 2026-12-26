import type { CompareOp, Expr, Value } from './ast.ts'
import type { Catalog, ColumnStats } from './catalog.ts'
import { columnsOf, compile, hasOuter, joinAnd, splitAnd } from './expr.ts'
import type { Compiled } from './expr.ts'
import { inputs, schema, walk } from './plan.ts'
import type { JoinType, Plan } from './plan.ts'

export interface Estimate {
  rows: number
  /** Expected work of this operator alone, in the same unit the executor counts. */
  work: number
}

/** Used when there is nothing better to go on. */
const GUESS = { equal: 0.05, other: 1 / 3 }

/** A guess at how many rounds a recursive query takes. */
const ROUNDS = 10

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
  /** Rows each round of a recursive query is expected to start from. */
  private rounds = new Map<string, number>()

  constructor(catalog: Catalog, query: Plan) {
    this.catalog = catalog
    this.learn(query)
  }

  /** Remember where every column of a plan comes from. Ids are never reused, so this can only add. */
  learn(plan: Plan) {
    for (const p of walk(plan)) {
      if (p.op === 'scan') this.aliases.set(p.alias, p.table)
      else if (p.op === 'project') for (const i of p.items) this.computed.set(i.id, i.expr)
      else if (p.op === 'aggregate') {
        for (const k of p.keys) if (k.expr.kind !== 'col' || k.expr.id !== k.id) this.computed.set(k.id, k.expr)
      } else if (p.op === 'append' || p.op === 'setOp' || p.op === 'recursive') {
        const from = schema(p.op === 'recursive' ? p.base : p.left)
        p.cols.forEach((id, i) => this.computed.set(id, { kind: 'col', id: from[i], name: id, type: 'NULL' }))
      }
    }
  }

  stats(columnId: string): ColumnStats | undefined {
    const behind = this.computed.get(columnId)
    if (behind) return behind.kind === 'col' ? this.stats(behind.id) : undefined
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
      // The value comes from an outer query, so it's known to exist but not what it is.
      if (stats && cmp.op === '=') return (1 - stats.nullFraction) / Math.max(1, stats.distinct)
    }
    if (e.kind === 'in' && e.arg.kind === 'col' && !e.list.some((x) => columnsOf(x).size || hasOuter(x))) {
      const stats = this.stats(e.arg.id)
      if (stats) {
        const values = new Set(e.list.map(constantValue).filter((v) => v !== null && v !== undefined))
        const hit = [...values].reduce<number>((sum, v) => sum + equalFraction(stats, v), 0)
        return clamp(e.negated ? 1 - stats.nullFraction - hit : hit)
      }
    }
    const columns = [...columnsOf(e)]
    if (columns.length === 1) {
      const stats = this.stats(columns[0])
      if (stats?.bounds.length) return sampled(e, columns[0], stats)
    }
    if (e.kind === 'bin' && e.op === '=') {
      // If only one side is known, such as when the other comes from a recursive query, go by that one.
      const known = [this.distinct(e.left), this.distinct(e.right)].filter(Number.isFinite)
      return known.length ? 1 / Math.max(1, ...known) : GUESS.equal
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
      .flatMap((p) => (p.op === 'filter' ? [p.pred] : p.op === 'indexScan' ? [p.cond, p.filter] : p.op === 'scan' || p.op === 'lookup' || p.op === 'indexUnion' ? [p.filter] : []))
      .flatMap(splitAnd)
      .filter((f) => [...columnsOf(f)].join() === column)
    return filters.length ? Math.max(1, all * this.selectivity(joinAnd(filters))) : all
  }

  /** How many different combinations of these values come out of `input`. Columns of one table can't combine in more ways than it has rows. */
  private combinations(exprs: Expr[], input: Plan, rows: number): number {
    const byTable = new Map<string, number>()
    for (const e of exprs) {
      const [column, ...others] = columnsOf(e)
      const table = column && !others.length ? column.slice(0, column.indexOf('.')) : ''
      byTable.set(table, (byTable.get(table) ?? 1) * this.distinctFrom(e, input))
    }
    let total = 1
    for (const [alias, combined] of byTable) {
      const table = this.aliases.get(alias)
      const own = [...walk(input)].find((p) => (p.op === 'scan' || p.op === 'indexScan' || p.op === 'indexUnion' || p.op === 'lookup') && p.alias === alias)
      const kept = own?.op === 'indexScan' ? this.selectivity(own.cond) * this.selectivity(own.filter) : own?.op === 'scan' || own?.op === 'indexUnion' || own?.op === 'lookup' ? this.selectivity(own.filter) : 1
      total *= table ? Math.min(combined, Math.max(1, this.tableRows(table) * kept)) : combined
    }
    return distinctAmong(rows, total)
  }

  // ── whole plans ──────────────────────────────────────────────────

  tableRows(table: string) {
    return this.catalog.tables.get(table)!.count
  }
  treeHeight(table: string, column: string) {
    return this.catalog.findIndex(table, column)?.tree.height ?? 1
  }

  estimate(plan: Plan): Map<number, Estimate> {
    const out = new Map<number, Estimate>()

    /**
     * Returns the rows a node would produce if it ran once, to the end. `share` is the part of that a LIMIT above will
     * actually ask for, and `runs` is how many times it runs, which is more than once inside a subquery.
     */
    const visit = (p: Plan, share: number, runs: number): number => {
      const done = (rows: number, work: number, streams = true) => {
        out.set(p.uid, { rows: rows * share * runs, work: work * (streams ? share : 1) * runs })
        return rows
      }
      switch (p.op) {
        case 'empty': return done(0, 0)
        case 'single': return done(1, 0)
        case 'scan': {
          const n = this.tableRows(p.table)
          return done(atLeastOne(n * this.selectivity(p.filter), n), n)
        }
        case 'indexScan': {
          const n = this.tableRows(p.table)
          const entries = n * this.selectivity(p.cond)
          return done(atLeastOne(entries * this.selectivity(p.filter), n), entries + this.treeHeight(p.table, p.column) * (p.points?.length ?? 1))
        }
        case 'indexUnion': {
          const n = this.tableRows(p.table)
          const entries = p.ranges.reduce((sum, r) => sum + n * this.selectivity(r.cond) + this.treeHeight(p.table, r.column) * (r.points?.length ?? 1), 0)
          return done(atLeastOne(n * this.selectivity(p.filter), n), entries)
        }
        case 'values': return done(p.rows.length, 0)
        case 'working': {
          // How long a recursive query goes on can't be known in advance. Its rows are guessed where it starts.
          const n = this.rounds.get(p.key) ?? 1
          return done(n, n)
        }
        case 'recursive': {
          const base = visit(p.base, 1, runs)
          this.rounds.set(p.key, base)
          const step = visit(p.step, 1, runs * ROUNDS)
          const total = base + step * ROUNDS
          return done(total, total)
        }
        case 'write': {
          const n = visit(p.input, 1, runs)
          const touched = this.catalog.indexes.filter((i) => i.table === p.table && (p.type !== 'update' || p.columns.includes(i.column)))
          return done(n, n + touched.reduce((sum, i) => sum + n * (i.tree.height + 1) * (p.type === 'update' ? 2 : 1), 0))
        }
        case 'lookup': throw new Error('Lookups are estimated with their join')
        case 'filter': {
          const n = visit(p.input, share, runs)
          return done(n * this.selectivity(p.pred), n)
        }
        case 'project': return done(visit(p.input, share, runs), 0)
        case 'apply': {
          const n = visit(p.input, share, runs)
          const times = p.once ? runs * Math.min(1, n) : runs * share * n
          const rows = visit(p.sub, 1, times)
          // EXISTS and a plain value only need the first row.
          const needed = p.mode === 'in' ? 1 : Math.min(1, 1 / Math.max(1, rows))
          if (needed < 1) visit(p.sub, needed, times)
          const compared = p.mode === 'in' ? (p.once ? rows / Math.max(1, n * share) : rows) : 0
          return done(n, n + n * compared)
        }
        case 'join': {
          const left = visit(p.left, share, runs)
          if (p.pair) {
            const plain = splitAnd(p.on).filter((c) => ![...columnsOf(c)].some((id) => p.pair!.some((s) => s.id === id)))
            const pairs = left * (p.right.op === 'lookup' ? this.tableRows(p.right.table) : visit(p.right, 1, runs)) * this.selectivity(joinAnd(plain))
            for (const s of p.pair) visit(s.sub, 1, runs * share * pairs)
          }
          if (p.algo === 'index' && p.right.op === 'lookup') {
            const inner = p.right
            const cost = this.indexJoinCost(left, inner, p.type)
            const kept = cost.entries * this.selectivity(inner.filter)
            out.set(inner.uid, { rows: kept * share * runs, work: cost.lookups * share * runs })
            const matches = cost.all * this.selectivity(inner.filter) * this.selectivity(p.residual)
            return done(this.joinRows(p, left, this.tableRows(inner.table) * this.selectivity(inner.filter), matches), left)
          }
          const right = visit(p.right, 1, runs)
          const selectivity = this.selectivity(p.on)
          const rows = this.joinRows(p, left, right, left * right * selectivity)
          if (p.algo === 'nested') return done(rows, this.pairs(p.type, left, right, selectivity))
          const candidates = this.hashCandidates(p.type, left, left * right * p.keys.reduce((s, k) => s * this.keySelectivity(k.left, k.right), 1), !!p.residual)
          out.set(p.uid, { rows: rows * share * runs, work: (right + (left + candidates) * share) * runs })
          return rows
        }
        case 'append': {
          const left = visit(p.left, share, runs)
          return done(left + visit(p.right, share, runs), 0)
        }
        case 'setOp': {
          const right = visit(p.right, 1, runs)
          const left = visit(p.left, share, runs)
          // Repeats are dropped. Beyond that there's nothing to go on, so call it half.
          const rows = this.combinations(columnsFrom(p.left), p.left, left) / 2
          out.set(p.uid, { rows: rows * share * runs, work: (right + left * share) * runs })
          return rows
        }
        case 'aggregate': {
          const n = visit(p.input, 1, runs)
          const groups = p.keys.length ? this.combinations(p.keys.map((k) => k.expr), p.input, n) : 1
          return done(groups, n, false)
        }
        case 'distinct': {
          const n = visit(p.input, share, runs)
          return done(this.combinations(columnsFrom(p.input), p.input, n), n)
        }
        case 'window': {
          const n = visit(p.input, 1, runs)
          // How many rows a sliding frame holds. RANGE counts in values and GROUPS in ties, so work out how many rows those are.
          const key = p.order[0] && this.stats(p.order[0].expr.kind === 'col' ? p.order[0].expr.id : '')
          const [low, high] = [key?.bounds[0], key?.bounds.at(-1)]
          const perUnit = { rows: 1, groups: n / Math.max(1, key?.distinct ?? n), range: typeof low === 'number' && typeof high === 'number' && high > low ? n / (high - low) : 1 }
          const again = p.fns.reduce((sum, { frame: { unit, start, end } }) => sum + (start.kind === 'unbounded' ? 0 : Math.min(n, (end.offset - start.offset) * perUnit[unit])), 0)
          return done(n, n + sortWork(n) + n * again, false)
        }
        case 'sort': {
          const n = visit(p.input, 1, runs)
          return done(n, sortWork(n), false)
        }
        case 'topN': {
          const n = visit(p.input, 1, runs)
          const keep = Math.min(n, p.limit + p.offset)
          // Most rows lose to the worst one kept, for one comparison. Later rows replace it less and less often.
          const replaced = keep ? keep * Math.log(Math.max(1, n / keep)) : 0
          return done(Math.max(0, keep - p.offset), n + (keep + replaced) * Math.log2(keep + 1) + sortWork(keep), false)
        }
        case 'limit': {
          const wanted = p.limit + p.offset
          const total = visit(p.input, 1, runs)
          const part = total > 0 ? Math.min(1, wanted / total) : 1
          if (part < 1) for (const child of inputs(p)) visit(child, part * share, runs)
          return done(Math.max(0, Math.min(total, wanted) - p.offset), 0)
        }
      }
    }
    visit(plan, 1, 1)
    return out
  }

  /** Rows that come out of a join, given how many pairs match. */
  joinRows(p: { type: JoinType; on: Expr | null; right: Plan }, left: number, right: number, matches: number) {
    switch (p.type) {
      case 'inner': return matches
      case 'left': return Math.max(matches, left)
      case 'full': return Math.max(matches, left, right)
      case 'semi': return left * this.matched(p.on, right, matches / Math.max(1, left))
      case 'anti': return left * (1 - this.matched(p.on, right, matches / Math.max(1, left)))
    }
  }

  /** The fraction of left rows that have at least one partner. */
  private matched(on: Expr | null, right: number, partners: number) {
    const [only, ...others] = splitAnd(on)
    if (only?.kind === 'bin' && only.op === '=' && !others.length) {
      // On a plain equality, compare how many different values each side has.
      const [a, b] = [this.distinct(only.left), this.distinct(only.right)]
      if (Number.isFinite(a) && Number.isFinite(b)) return clamp(distinctAmong(right, Math.min(a, b)) / Math.max(1, a, b))
    }
    return 1 - Math.exp(-partners)
  }

  /** Pairs a nested loop compares. Semi and anti joins stop at the first match. */
  pairs(type: JoinType, left: number, right: number, selectivity: number) {
    return left * (type === 'semi' || type === 'anti' ? Math.min(right, 1 / Math.max(selectivity, 1e-9)) : right)
  }

  hashCandidates(type: JoinType, left: number, candidates: number, residual: boolean) {
    return (type === 'semi' || type === 'anti') && !residual ? Math.min(left, candidates) : candidates
  }

  keySelectivity(left: Expr, right: Expr) {
    return this.single({ kind: 'bin', op: '=', left, right, type: 'BOOLEAN' })
  }

  /** Cost of looking up `outer` keys, one at a time, in the inner table's index. */
  indexJoinCost(outer: number, inner: { alias: string; table: string; column: string; key: Expr; filter: Expr | null }, type: JoinType) {
    const col: Expr = { kind: 'col', id: `${inner.alias}.${inner.column}`, name: inner.column, type: 'NULL' }
    const all = outer * this.tableRows(inner.table) * this.keySelectivity(inner.key, col)
    const entries = this.hashCandidates(type, outer, all, !!inner.filter)
    return { all, entries, lookups: outer * this.treeHeight(inner.table, inner.column) + entries }
  }

  total(plan: Plan): number {
    let sum = 0
    for (const e of this.estimate(plan).values()) sum += e.work
    return sum
  }
}

/** A plan's output columns as expressions, seen through a projection if there is one. */
function columnsFrom(p: Plan): Expr[] {
  return p.op === 'project' ? p.items.map((i) => i.expr) : schema(p).map((id) => ({ kind: 'col', id, name: id, type: 'NULL' }))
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
