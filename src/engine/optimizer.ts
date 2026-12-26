import type { Expr } from './ast.ts'
import type { Catalog } from './catalog.ts'
import { Estimator, columnVsConstant } from './estimate.ts'
import { FALSE, TRUE, columnsOf, compile, joinAnd, mapChildren, show, splitAnd, tablesOf } from './expr.ts'
import { aliasesOf, mapInputs, node, schema } from './plan.ts'
import type { Bound, IndexScan, Join, Lookup, Plan, Scan } from './plan.ts'

export type RuleId = 'fold' | 'outer' | 'push' | 'index' | 'algorithm' | 'reorder' | 'topN' | 'prune'

interface Context {
  catalog: Catalog
  est: Estimator
  enabled: (id: RuleId) => boolean
  note: (text: string) => void
}

export interface Rule {
  id: RuleId
  title: string
  /** One or two sentences on why this is safe and why it helps. */
  why: string
  apply: (plan: Plan, ctx: Context) => Plan
}

export interface Step {
  id: 'written' | RuleId
  title: string
  why: string
  notes: string[]
  plan: Plan
}

export const RULES: Rule[] = [
  {
    id: 'fold',
    title: 'Work out constants',
    why: "Anything that doesn't depend on a row is worked out once, before the query starts.",
    apply: foldConstants,
  },
  {
    id: 'outer',
    title: 'Simplify outer joins',
    why: 'A LEFT JOIN keeps unmatched rows by filling them with NULLs. If a later filter throws those rows away, a plain JOIN gives the same answer and can be reordered.',
    apply: simplifyOuterJoins,
  },
  {
    id: 'push',
    title: 'Filter early',
    why: "Rows that will be thrown away in the end shouldn't be joined first. Each condition moves down to the first place where its columns exist.",
    apply: pushFilters,
  },
  {
    id: 'index',
    title: 'Use indexes',
    why: 'An index is a sorted tree. When a filter names an indexed column, the engine can walk straight to the matching rows and skip the rest of the table.',
    apply: useIndexes,
  },
  {
    id: 'algorithm',
    title: 'Pick join algorithms',
    why: 'Comparing every pair is the slowest way to join. When the condition is an equality, a hash table or an index finds the partner of each row directly.',
    apply: pickAlgorithms,
  },
  {
    id: 'reorder',
    title: 'Reorder joins',
    why: 'Joins give the same answer in any order, but not at the same cost. The optimizer prices every order from the statistics and keeps the cheapest.',
    apply: reorderJoins,
  },
  {
    id: 'topN',
    title: 'Keep only the top rows',
    why: 'With ORDER BY and LIMIT, there is no need to sort everything. A small heap holds the best rows seen so far.',
    apply: sortWithLimit,
  },
  {
    id: 'prune',
    title: 'Drop unused columns',
    why: "Columns that nothing above needs are left behind when the table is read. The same rows are touched, but far less data moves between operators.",
    apply: pruneColumns,
  },
]

export function optimize(written: Plan, catalog: Catalog, disabled: ReadonlySet<RuleId> = new Set()): Step[] {
  const est = new Estimator(catalog, written)
  const steps: Step[] = [
    {
      id: 'written', title: 'As written', notes: [], plan: written,
      why: 'This is what the SQL literally says: join the tables in the order they appear by comparing every pair of rows, then filter, group and sort.',
    },
  ]
  let plan = written
  for (const rule of RULES) {
    if (disabled.has(rule.id)) continue
    const notes: string[] = []
    const next = rule.apply(plan, { catalog, est, enabled: (id) => !disabled.has(id), note: (t) => notes.push(t) })
    if (!notes.length) continue // the rule found nothing to do
    plan = next
    steps.push({ id: rule.id, title: rule.title, why: rule.why, notes, plan })
  }
  return steps
}

// ── 1. constants ───────────────────────────────────────────────────

const NEGATED: Record<string, any> = { '=': '<>', '<>': '=', '<': '>=', '>=': '<', '>': '<=', '<=': '>' }

export function fold(e: Expr): Expr {
  const x = mapChildren(e, fold)
  if (x.kind === 'lit' || x.kind === 'col' || x.kind === 'agg') return x
  if (x.kind === 'bin' && (x.op === 'AND' || x.op === 'OR')) {
    const [stops, passes] = x.op === 'AND' ? [FALSE, TRUE] : [TRUE, FALSE]
    const is = (side: Expr, lit: Expr) => side.kind === 'lit' && side.value !== null && !!side.value === (lit === TRUE)
    if (is(x.left, stops) || is(x.right, stops)) return stops
    if (is(x.left, passes) && x.right.type === 'BOOLEAN') return x.right
    if (is(x.right, passes) && x.left.type === 'BOOLEAN') return x.left
  }
  // NOT (a > b) is the same as a <= b, including when either side is NULL.
  if (x.kind === 'not' && x.arg.kind === 'bin' && x.arg.op in NEGATED) return { ...x.arg, op: NEGATED[x.arg.op] }
  if (x.kind === 'in' && x.list.length === 1) return { kind: 'bin', op: x.negated ? '<>' : '=', left: x.arg, right: x.list[0], type: 'BOOLEAN' }
  if (!columnsOf(x).size && !hasAggregate(x)) return { kind: 'lit', value: compile(x, new Map())([]), type: x.type }
  return x
}

function hasAggregate(e: Expr): boolean {
  let found = e.kind === 'agg'
  mapChildren(e, (c) => ((found ||= hasAggregate(c)), c))
  return found
}

function foldConstants(plan: Plan, ctx: Context): Plan {
  const seen = new Set<string>()
  const f = <T extends Expr | null>(e: T): T => {
    if (!e) return e
    const out = fold(e)
    const [before, after] = [show(e), show(out)]
    if (before !== after && !seen.has(before)) {
      seen.add(before)
      ctx.note(`\`${before}\` becomes \`${after}\`.`)
    }
    return out as T
  }
  const isFalse = (e: Expr | null) => e?.kind === 'lit' && !e.value
  const isTrue = (e: Expr | null) => e?.kind === 'lit' && !!e.value

  /** Fold each part of an AND on its own, so the notes stay short. */
  const condition = (e: Expr): Expr => fold(joinAnd(splitAnd(e).map(f))!)

  const visit = (p: Plan): Plan => {
    const q = mapInputs(p, visit)
    switch (q.op) {
      case 'filter': {
        const pred = condition(q.pred)
        if (isTrue(pred)) return ctx.note(`\`${show(q.pred)}\` is always true, so the filter goes away.`), q.input
        if (isFalse(pred)) return ctx.note(`\`${show(q.pred)}\` can never be true, so nothing needs to be read.`), node({ op: 'empty', cols: schema(q.input) })
        return { ...q, pred }
      }
      case 'join': {
        const on = q.on && condition(q.on)
        if (isTrue(on)) return { ...q, on: null }
        if (q.type === 'inner' && (isFalse(on) || q.left.op === 'empty' || q.right.op === 'empty')) return node({ op: 'empty', cols: schema(q) })
        return { ...q, on }
      }
      case 'project': return { ...q, items: q.items.map((i) => ({ ...i, expr: f(i.expr) })) }
      case 'aggregate': return { ...q, keys: q.keys.map((k) => ({ ...k, expr: f(k.expr) })), aggs: q.aggs.map((a) => ({ ...a, arg: f(a.arg) })) }
      case 'sort': return { ...q, keys: q.keys.map((k) => ({ ...k, expr: f(k.expr) })) }
      default: return q
    }
  }
  return visit(plan)
}

// ── 2. outer joins ─────────────────────────────────────────────────

const union = <T>(...sets: Set<T>[]) => new Set(sets.flatMap((s) => [...s]))
const intersect = <T>(a: Set<T>, b: Set<T>) => new Set([...a].filter((x) => b.has(x)))

/** Tables whose columns being all NULL makes this expression NULL. */
function nullsPropagateFrom(e: Expr): Set<string> {
  switch (e.kind) {
    case 'col': return tablesOf(e)
    case 'bin': {
      const [l, r] = [nullsPropagateFrom(e.left), nullsPropagateFrom(e.right)]
      return e.op === 'AND' || e.op === 'OR' ? intersect(l, r) : union(l, r)
    }
    case 'not': case 'neg': case 'cast': case 'in': return nullsPropagateFrom(e.arg)
    case 'like': return union(nullsPropagateFrom(e.arg), nullsPropagateFrom(e.pattern))
    case 'func': return e.name === 'COALESCE' ? new Set() : union(...e.args.map(nullsPropagateFrom))
    default: return new Set()
  }
}

/** Tables whose columns being all NULL means this condition can't be true. */
function rejectsNullsFrom(e: Expr | null): Set<string> {
  if (!e) return new Set()
  if (e.kind === 'bin' && e.op === 'AND') return union(rejectsNullsFrom(e.left), rejectsNullsFrom(e.right))
  if (e.kind === 'bin' && e.op === 'OR') return intersect(rejectsNullsFrom(e.left), rejectsNullsFrom(e.right))
  if (e.kind === 'isnull') return e.negated ? nullsPropagateFrom(e.arg) : new Set()
  return nullsPropagateFrom(e)
}

function simplifyOuterJoins(plan: Plan, ctx: Context): Plan {
  const visit = (p: Plan, rejected: Set<string>): Plan => {
    if (p.op === 'filter') return node({ ...p, input: visit(p.input, union(rejected, rejectsNullsFrom(p.pred))) })
    if (p.op !== 'join') return mapInputs(p, (c) => visit(c, new Set()))
    let type = p.type
    if (type === 'left') {
      const [killer] = intersect(rejected, aliasesOf(p.right))
      if (killer) {
        type = 'inner'
        ctx.note(`A later condition needs a real value from \`${killer}\`, so its LEFT JOIN becomes a JOIN.`)
      }
    }
    const passedOn = type === 'inner' ? union(rejected, rejectsNullsFrom(p.on)) : rejected
    return node({ ...p, type, left: visit(p.left, passedOn), right: visit(p.right, type === 'inner' ? passedOn : new Set()) })
  }
  return visit(plan, new Set())
}

// ── 3. filters ─────────────────────────────────────────────────────

interface Loose {
  expr: Expr
  from: 'where' | 'on'
}

const within = (part: Set<string>, whole: Set<string>) => [...part].every((x) => whole.has(x))

function pushFilters(plan: Plan, ctx: Context): Plan {
  const keepAbove = (p: Plan, loose: Loose[]): Plan => {
    const pred = joinAnd(loose.map((l) => l.expr))
    return pred ? node({ op: 'filter', input: p, pred }) : p
  }

  /** Rebuild `p` with the loose conditions applied as low down as they can go. */
  const push = (p: Plan, loose: Loose[]): Plan => {
    switch (p.op) {
      case 'filter':
        return push(p.input, [...loose, ...splitAnd(p.pred).map((expr) => ({ expr, from: 'where' as const }))])

      case 'scan': {
        if (!loose.length) return p
        for (const l of loose) ctx.note(`\`${show(l.expr)}\` is now checked while reading ${named(p)}.`)
        return node({ ...p, filter: joinAnd([...splitAnd(p.filter), ...loose.map((l) => l.expr)]) })
      }

      case 'join': {
        const [left, right] = [aliasesOf(p.left), aliasesOf(p.right)]
        const goLeft: Loose[] = []
        const goRight: Loose[] = []
        const stay: Loose[] = []
        const above: Loose[] = []
        const on = splitAnd(p.on).map((expr) => ({ expr, from: 'on' as const }))
        if (p.type === 'inner') {
          for (const l of [...on, ...loose]) {
            const tables = tablesOf(l.expr)
            if (within(tables, left)) goLeft.push(l)
            else if (within(tables, right)) goRight.push(l)
            else {
              if (l.from === 'where') ctx.note(`\`${show(l.expr)}\` links two tables, so it becomes a join condition.`)
              stay.push({ ...l, from: 'on' })
            }
          }
        } else {
          // LEFT JOIN: WHERE conditions may only move to the side that is kept whole,
          // and ON conditions may only move to the side that can go missing.
          for (const l of loose) (within(tablesOf(l.expr), left) ? goLeft : above).push(l)
          for (const l of on) (within(tablesOf(l.expr), right) ? goRight : stay).push(l)
        }
        return keepAbove(node({ ...p, left: push(p.left, goLeft), right: push(p.right, goRight), on: joinAnd(stay.map((l) => l.expr)) }), above)
      }

      case 'aggregate': {
        // A condition on a GROUP BY column drops whole groups, so it can drop their rows up front instead.
        const plain = new Set(p.keys.filter((k) => k.expr.kind === 'col').map((k) => k.id))
        const below: Loose[] = []
        const above: Loose[] = []
        for (const l of loose) {
          const columns = columnsOf(l.expr)
          if (columns.size && within(columns, plain)) {
            ctx.note(`\`${show(l.expr)}\` only looks at a GROUP BY column, so it runs before grouping.`)
            below.push(l)
          } else above.push(l)
        }
        return keepAbove(node({ ...p, input: push(p.input, below) }), above)
      }

      default: return keepAbove(mapInputs(p, (c) => push(c, [])), loose)
    }
  }
  return push(plan, [])
}

const named = (p: { table: string; alias: string }) => (p.table === p.alias ? p.table : `${p.table} (${p.alias})`)

// ── 4. indexes ─────────────────────────────────────────────────────

/** The index scan that would answer part of this scan's filter with this column's index, if there is one. */
function indexScanOn(scan: Scan, column: string): IndexScan | null {
  let lo: Bound | undefined
  let hi: Bound | undefined
  const used: Expr[] = []
  const rest: Expr[] = []
  for (const part of splitAnd(scan.filter)) {
    const cmp = columnVsConstant(part)
    const usable = cmp && cmp.col.id === `${scan.alias}.${column}` && cmp.op !== '<>'
    const wantsLo = usable && (cmp.op === '=' || cmp.op[0] === '>')
    const wantsHi = usable && (cmp.op === '=' || cmp.op[0] === '<')
    if (!usable || (wantsLo && lo) || (wantsHi && hi)) {
      rest.push(part)
      continue
    }
    const bound = { value: cmp.constant, open: cmp.op === '<' || cmp.op === '>' }
    if (wantsLo) lo = bound
    if (wantsHi) hi = bound
    used.push(part)
  }
  if (!used.length) return null
  const { table, alias, cols } = scan
  return node({ op: 'indexScan', table, alias, cols, column, cond: joinAnd(used)!, lo, hi, filter: joinAnd(rest) })
}

function useIndexes(plan: Plan, ctx: Context): Plan {
  const visit = (p: Plan): Plan => {
    if (p.op !== 'scan') return mapInputs(p, visit)
    let best: Scan | IndexScan = p
    let cost = ctx.est.total(p)
    for (const index of ctx.catalog.indexes) {
      if (index.table !== p.table) continue
      const option = indexScanOn(p, index.column)
      if (!option) continue
      const price = ctx.est.total(option)
      if (price < cost) [best, cost] = [option, price]
    }
    if (best.op === 'indexScan') ctx.note(`The index on ${p.table}.${best.column} finds \`${show(best.cond)}\` without reading the whole table.`)
    return best
  }
  return visit(plan)
}

// ── 5. join algorithms ─────────────────────────────────────────────

interface Priced {
  plan: Join
  /** Work of the join itself, on top of producing its inputs. */
  work: number
  /** An index join never reads its right input, so that input's cost doesn't count. */
  skipsRight: boolean
}

/** Every way to join these two inputs in this order, with its price. */
function joinOptions(left: Plan, right: Plan, type: Join['type'], conditions: Expr[], rows: { left: number; right: number }, ctx: Context): Priced[] {
  const on = joinAnd(conditions)
  const [leftTables, rightTables] = [aliasesOf(left), aliasesOf(right)]
  const equalities = conditions.flatMap((expr) => {
    if (expr.kind !== 'bin' || expr.op !== '=') return []
    const [a, b] = [tablesOf(expr.left), tablesOf(expr.right)]
    if (!a.size || !b.size) return []
    if (within(a, leftTables) && within(b, rightTables)) return [{ expr, left: expr.left, right: expr.right }]
    if (within(b, leftTables) && within(a, rightTables)) return [{ expr, left: expr.right, right: expr.left }]
    return []
  })

  const base = { op: 'join' as const, type, left, right, on }
  const options: Priced[] = [
    { plan: node({ ...base, algo: 'nested', keys: [], residual: null }), work: rows.left * rows.right, skipsRight: false },
  ]
  if (!ctx.enabled('algorithm')) return options

  if (equalities.length) {
    const residual = joinAnd(conditions.filter((c) => !equalities.some((e) => e.expr === c)))
    const candidates = equalities.reduce((n, k) => n * ctx.est.keySelectivity(k.left, k.right), rows.left * rows.right)
    const keys = equalities.map(({ left, right }) => ({ left, right }))
    options.push({ plan: node({ ...base, algo: 'hash', keys, residual }), work: rows.left + rows.right + candidates, skipsRight: false })
  }
  if (ctx.enabled('index') && (right.op === 'scan' || right.op === 'indexScan')) {
    for (const k of equalities) {
      if (k.right.kind !== 'col') continue
      const column = k.right.id.slice(right.alias.length + 1)
      if (!ctx.catalog.findIndex(right.table, column)) continue
      const filter = right.op === 'scan' ? right.filter : joinAnd([...splitAnd(right.cond), ...splitAnd(right.filter)])
      const lookup: Lookup = node({ op: 'lookup', table: right.table, alias: right.alias, cols: right.cols, column, key: k.left, filter })
      const residual = joinAnd(conditions.filter((c) => c !== k.expr))
      const work = rows.left + ctx.est.indexJoinCost(rows.left, lookup).lookups
      options.push({ plan: node({ ...base, algo: 'index', right: lookup, keys: [{ left: k.left, right: k.right }], residual }), work, skipsRight: true })
    }
  }
  return options
}

const rowsOf = (p: Plan, ctx: Context) => ctx.est.estimate(p).get(p.uid)!.rows

function cheapest(options: Priced[], rightCost: number) {
  const price = (o: Priced) => o.work + (o.skipsRight ? 0 : rightCost)
  return options.reduce((a, b) => (price(b) < price(a) ? b : a))
}

function pickAlgorithms(plan: Plan, ctx: Context): Plan {
  const visit = (p: Plan): Plan => {
    const q = mapInputs(p, visit)
    if (q.op !== 'join') return q
    const rows = { left: rowsOf(q.left, ctx), right: rowsOf(q.right, ctx) }
    const best = cheapest(joinOptions(q.left, q.right, q.type, splitAnd(q.on), rows, ctx), ctx.est.total(q.right)).plan
    if (best.algo === 'hash') ctx.note(`Hash join on \`${best.keys.map((k) => `${show(k.left)} = ${show(k.right)}`).join(' AND ')}\`: build a table from one side, then look up each row of the other.`)
    if (best.algo === 'index') ctx.note(`Index join: for each row, look up \`${show(best.keys[0].right)}\` in its tree.`)
    return best
  }
  return visit(plan)
}

// ── 6. join order ──────────────────────────────────────────────────

/** Past this many tables, trying every order takes longer than it saves. */
const MAX_REORDER = 9

function reorderJoins(plan: Plan, ctx: Context): Plan {
  const visit = (p: Plan): Plan => {
    if (p.op !== 'join' || p.type !== 'inner') return mapInputs(p, visit)

    // A run of inner joins is really one set of tables and one set of conditions. Outer joins stay put, as single inputs.
    const leaves: Plan[] = []
    const conditions: Expr[] = []
    const flatten = (q: Plan) => {
      if (q.op === 'join' && q.type === 'inner') {
        flatten(q.left)
        flatten(q.right.op === 'lookup' ? unlookup(q.right, ctx) : q.right)
        conditions.push(...splitAnd(q.on))
      } else leaves.push(visit(q))
    }
    flatten(p)
    const same = rebuild(p, leaves)
    if (leaves.length > MAX_REORDER) return same
    const best = searchOrders(leaves, conditions, ctx)
    if (ctx.est.total(best) >= ctx.est.total(same) * 0.999) return same
    const before = order(same)
    const after = order(best)
    ctx.note(
      before.join() === after.join()
        ? 'The order stays the same, but the joins are grouped more cheaply.'
        : `Join order was ${before.join(', ')}. It's now ${after.join(', ')}.`,
    )
    return best
  }
  return visit(plan)
}

const order = (p: Plan): string[] => {
  if (p.op === 'scan' || p.op === 'indexScan' || p.op === 'lookup') return [p.alias]
  return p.op === 'join' ? [...order(p.left), ...order(p.right)] : 'input' in p ? order(p.input) : []
}

/** Turn the inner side of an index join back into an ordinary scan, so it can be placed anywhere. */
function unlookup(p: Lookup, ctx: Context): Plan {
  const { table, alias, cols, filter } = p
  const scan = node({ op: 'scan', table, alias, cols, filter })
  return ctx.enabled('index') ? useIndexes(scan, { ...ctx, note: () => {} }) : scan
}

/** The original join tree with its (possibly rewritten) leaves put back. */
function rebuild(p: Plan, leaves: Plan[]): Plan {
  let next = 0
  const go = (q: Plan): Plan => {
    if (q.op !== 'join' || q.type !== 'inner') return leaves[next++]
    const left = go(q.left)
    if (q.right.op === 'lookup') return next++, node({ ...q, left })
    return node({ ...q, left, right: go(q.right) })
  }
  return go(p)
}

/**
 * Dynamic programming over sets of tables (Selinger, 1979). The cheapest way to join {a, b, c} is
 * the cheapest way to join two smaller sets that make it up, so each set is solved only once.
 * Sets are bitmasks: bit i stands for leaves[i].
 */
function searchOrders(leaves: Plan[], conditions: Expr[], ctx: Context): Plan {
  const all = (1 << leaves.length) - 1
  const tables = leaves.map(aliasesOf)
  const masked = conditions.map((expr) => {
    const needs = tablesOf(expr)
    return { expr, mask: tables.reduce((m, t, i) => ([...needs].some((x) => t.has(x)) ? m | (1 << i) : m), 0) }
  })
  // A condition on a single input has no join to live on. Early filtering normally places these, but it can be switched off.
  const single = (mask: number) => (mask & (mask - 1)) === 0
  leaves = leaves.map((input, i) => {
    const pred = joinAnd(masked.filter((c) => single(c.mask) && (c.mask || 1) === 1 << i).map((c) => c.expr))
    return pred ? node({ op: 'filter', input, pred }) : input
  })
  const wanted = masked.filter((c) => !single(c.mask)).map((c) => ({ ...c, selectivity: ctx.est.selectivity(c.expr) }))

  const best: { plan: Plan; cost: number; rows: number }[] = []
  leaves.forEach((plan, i) => (best[1 << i] = { plan, cost: ctx.est.total(plan), rows: rowsOf(plan, ctx) }))

  for (let set = 1; set <= all; set++) {
    if (best[set]) continue // a single table
    // The size of a join result doesn't depend on the order it was joined in.
    let rows = 1
    for (let i = 0; i < leaves.length; i++) if (set & (1 << i)) rows *= best[1 << i].rows
    for (const c of wanted) if ((c.mask & ~set) === 0) rows *= c.selectivity

    for (let left = (set - 1) & set; left; left = (left - 1) & set) {
      const right = set ^ left
      const [l, r] = [best[left], best[right]]
      if (best[set] && l.cost >= best[set].cost) continue
      // Conditions that fit neither side alone are the ones this join has to check.
      const here = wanted.filter((c) => (c.mask & ~set) === 0 && c.mask & left && c.mask & right).map((c) => c.expr)
      for (const o of joinOptions(l.plan, r.plan, 'inner', here, { left: l.rows, right: r.rows }, ctx)) {
        const cost = l.cost + (o.skipsRight ? 0 : r.cost) + o.work
        if (!best[set] || cost < best[set].cost) best[set] = { plan: o.plan, cost, rows }
      }
    }
  }
  return best[all].plan
}

// ── 7. ORDER BY + LIMIT ────────────────────────────────────────────

function sortWithLimit(plan: Plan, ctx: Context): Plan {
  const visit = (p: Plan): Plan => {
    if (p.op === 'limit' && p.input.op === 'sort') {
      const { limit, offset, input } = p
      const topN = node({ op: 'topN', input: input.input, keys: input.keys, limit, offset })
      if (ctx.est.total(topN) > ctx.est.total(p)) return mapInputs(p, visit) // keeping nearly every row is no cheaper than sorting
      ctx.note(`Only ${limit + offset} row${limit + offset === 1 ? '' : 's'} have to be kept in order, instead of sorting every row.`)
      return mapInputs(topN, visit)
    }
    return mapInputs(p, visit)
  }
  return visit(plan)
}

// ── 8. columns ─────────────────────────────────────────────────────

function pruneColumns(plan: Plan, ctx: Context): Plan {
  const columns = (...exprs: (Expr | null)[]) => union(...exprs.map((e) => (e ? columnsOf(e) : new Set<string>())))
  const visit = (p: Plan, needed: Set<string>): Plan => {
    switch (p.op) {
      case 'scan': case 'indexScan': case 'lookup': case 'empty': {
        const cols = p.cols.filter((c) => needed.has(c))
        if (cols.length === p.cols.length) return p
        if (p.op !== 'empty') ctx.note(`${named(p)}: ${cols.length} of ${p.cols.length} columns kept.`)
        return node({ ...p, cols })
      }
      case 'join': {
        const down = union(needed, columns(p.on, p.residual, ...p.keys.flatMap((k) => [k.left, k.right])))
        // An index join has already matched the key inside the tree, so the inner copy isn't needed above.
        const right = p.algo === 'index' ? union(needed, columns(p.residual)) : down
        return node({ ...p, left: visit(p.left, down), right: visit(p.right, right) })
      }
      case 'filter': return node({ ...p, input: visit(p.input, union(needed, columns(p.pred))) })
      case 'project': return node({ ...p, input: visit(p.input, columns(...p.items.map((i) => i.expr))) })
      case 'aggregate': return node({ ...p, input: visit(p.input, columns(...p.keys.map((k) => k.expr), ...p.aggs.map((a) => a.arg))) })
      case 'sort': case 'topN': return node({ ...p, input: visit(p.input, union(needed, columns(...p.keys.map((k) => k.expr)))) })
      case 'distinct': return node({ ...p, input: visit(p.input, new Set(schema(p.input))) })
      case 'limit': return node({ ...p, input: visit(p.input, needed) })
    }
  }
  return visit(plan, new Set(schema(plan)))
}
