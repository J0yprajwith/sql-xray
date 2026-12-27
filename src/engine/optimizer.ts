import type { Expr } from './ast.ts'
import type { Catalog } from './catalog.ts'
import { Estimator, columnVsConstant } from './estimate.ts'
import { FALSE, TRUE, columnsOf, compile, joinAnd, mapChildren, show, some, splitAnd, substitute, tablesOf } from './expr.ts'
import { FUNCTIONS } from './functions.ts'
import { flattenSubqueries } from './flatten.ts'
import { ROW, aliasesOf, mapExprs, mapInputs, node, schema, walk } from './plan.ts'
import type { Bound, IndexRange, IndexScan, IndexUnion, Join, Limit, Lookup, Plan, Scan, Sort, SortKey } from './plan.ts'

export type RuleId = 'fold' | 'flatten' | 'outer' | 'push' | 'index' | 'algorithm' | 'reorder' | 'order' | 'topN' | 'prune'

interface Context {
  catalog: Catalog
  est: Estimator
  enabled: (id: RuleId) => boolean
  note: (text: string) => void
  /** The price of a plan once every later rule has had its turn. */
  priced: (plan: Plan) => number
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
    id: 'flatten',
    title: 'Flatten subqueries',
    why: 'As written, a subquery runs again for every row around it. If the answer never changes, once is enough. If it does, a join can often find all the answers in one pass.',
    apply: (plan, ctx) => flattenSubqueries(plan, ctx),
  },
  {
    id: 'outer',
    title: 'Simplify outer joins',
    why: 'An outer join keeps unmatched rows by filling them with NULLs. If a later filter throws those rows away, a plain JOIN gives the same answer and can be reordered.',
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
    why: 'An index keeps one column in sorted order, like the index at the back of a book. When a filter names that column, the database can go straight to the matching rows and skip the rest of the table.',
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
    why: 'Joins give the same answer in any order, but not at the same cost. The optimizer estimates what each order would cost and keeps the cheapest.',
    apply: reorderJoins,
  },
  {
    id: 'order',
    title: 'Skip the sort',
    why: 'An index is already in order. Reading a table through one can make a sort unnecessary, and with LIMIT the reading can stop after a few rows.',
    apply: skipSorts,
  },
  {
    id: 'topN',
    title: 'Keep only the top rows',
    why: "With ORDER BY and LIMIT, there is no need to sort everything. It's enough to remember the best rows seen so far.",
    apply: sortWithLimit,
  },
  {
    id: 'prune',
    title: 'Drop unused columns',
    why: "Columns that nothing above needs are left behind when the table is read. The same rows are touched, but far less data is passed along.",
    apply: pruneColumns,
  },
]

export function optimize(written: Plan, catalog: Catalog, disabled: ReadonlySet<RuleId> = new Set()): Step[] {
  const est = new Estimator(catalog, written)
  const steps: Step[] = [
    {
      id: 'written', title: 'As written', notes: [], plan: written,
      why: 'This is what the SQL literally says: ' +
        ([...walk(written)].some((p) => p.op === 'join')
          ? 'join the tables in the order they appear by comparing every pair of rows, then filter, group and sort.'
          : 'read the table row by row, then do the rest of the query one part at a time.') +
        ([...walk(written)].some((p) => p.op === 'apply') ? ' Subqueries run again for every row.' : ''),
    },
  ]
  let plan = written
  const active = RULES.filter((r) => !disabled.has(r.id))
  const context = (at: number, note: Context['note']): Context => ({
    catalog, est, note, enabled: (id) => !disabled.has(id),
    priced: (p) => {
      est.learn(p)
      const later = active.slice(at + 1).filter((r) => r.id !== 'prune') // dropping columns doesn't change the work
      return est.total(later.reduce((q, rule, i) => rule.apply(q, context(at + 1 + i, () => {})), p))
    },
  })
  for (const [at, rule] of active.entries()) {
    const notes: string[] = []
    const next = rule.apply(plan, context(at, (t) => notes.push(t)))
    if (!notes.length) continue // the rule found nothing to do
    plan = next
    est.learn(plan)
    steps.push({ id: rule.id, title: rule.title, why: rule.why, notes, plan })
  }
  return steps
}

// ── 1. constants ───────────────────────────────────────────────────

const NEGATED: Record<string, any> = { '=': '<>', '<>': '=', '<': '>=', '>=': '<', '>': '<=', '<=': '>', IS: 'IS NOT', 'IS NOT': 'IS' }

export function fold(e: Expr): Expr {
  const x = mapChildren(e, fold)
  if (x.kind === 'lit' || x.kind === 'col' || x.kind === 'outer' || x.kind === 'agg') return x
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
  if (!some(x, (y) => y.kind === 'col' || y.kind === 'outer' || y.kind === 'agg')) return { kind: 'lit', value: compile(x, new Map())([]), type: x.type }
  return x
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
      default: return mapExprs(q, f)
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
      if (e.op === 'IS' || e.op === 'IS NOT') return new Set() // these always have an answer
      const [l, r] = [nullsPropagateFrom(e.left), nullsPropagateFrom(e.right)]
      return e.op === 'AND' || e.op === 'OR' ? intersect(l, r) : union(l, r)
    }
    case 'not': case 'neg': case 'cast': case 'in': return nullsPropagateFrom(e.arg)
    case 'like': return union(nullsPropagateFrom(e.arg), nullsPropagateFrom(e.pattern))
    case 'func': return FUNCTIONS[e.name]?.strict ? union(...e.args.map(nullsPropagateFrom)) : new Set()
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

const side = (alias: string) => (alias.startsWith('#') ? 'the subquery' : `\`${alias}\``)

function simplifyOuterJoins(plan: Plan, ctx: Context): Plan {
  const visit = (p: Plan, rejected: Set<string>): Plan => {
    if (p.op === 'filter') return node({ ...p, input: visit(p.input, union(rejected, rejectsNullsFrom(p.pred))) })
    if (p.op === 'apply') return node({ ...p, input: visit(p.input, rejected), sub: visit(p.sub, new Set()) })
    if (p.op !== 'join') return mapInputs(p, (c) => visit(c, new Set()))
    let { type, left, right } = p
    const needs = (side: Plan) => [...intersect(rejected, aliasesOf(side))][0]
    if (type === 'full') {
      // Rows without a left partner have NULLs on the left, so needing a real value there rules them out. The same goes for the right.
      const [l, r] = [needs(left), needs(right)]
      if (l && r) ctx.note(`Later conditions need real values from both ${side(l)} and ${side(r)}, so the FULL JOIN becomes a JOIN.`)
      else if (l || r) ctx.note(`A later condition needs a real value from ${side((l ?? r)!)}, so the FULL JOIN only has to keep the rows of that side.`)
      if (l || r) type = l && r ? 'inner' : 'left'
      if (r && !l) [left, right] = [right, left]
    } else if (type === 'left' && needs(right)) {
      type = 'inner'
      ctx.note(`A later condition needs a real value from ${side(needs(right)!)}, so its outer join becomes a plain JOIN.`)
    }
    // An inner or semi join also throws away whatever its own condition rejects.
    const strict = type === 'inner' || type === 'semi'
    const passedOn = strict ? union(rejected, rejectsNullsFrom(p.on)) : type === 'full' ? new Set<string>() : rejected
    return node({ ...p, type, left: visit(left, passedOn), right: visit(right, type === 'inner' ? passedOn : new Set()) })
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
        if (p.type === 'full') {
          // Both sides are kept whole, so nothing can move past the join in either direction.
          above.push(...loose)
          stay.push(...on)
        } else if (p.type === 'inner') {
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
          // An anti join works the same way. A semi join may also filter its left side by its own condition.
          for (const l of loose) (within(tablesOf(l.expr), left) ? goLeft : above).push(l)
          for (const l of on) {
            const tables = tablesOf(l.expr)
            if (within(tables, right)) goRight.push(l)
            else if (p.type === 'semi' && within(tables, left)) goLeft.push(l)
            else stay.push(l)
          }
        }
        return keepAbove(node({ ...p, left: push(p.left, goLeft), right: push(p.right, goRight), on: joinAnd(stay.map((l) => l.expr)) }), above)
      }

      case 'aggregate': {
        // A condition on what's grouped by drops whole groups, so it can drop their rows up front instead.
        const keys = new Map(p.keys.map((k) => [k.id, k.expr]))
        const known = new Set(keys.keys())
        const below: Loose[] = []
        const above: Loose[] = []
        for (const l of loose) {
          const columns = columnsOf(l.expr)
          if (columns.size && within(columns, known)) {
            ctx.note(`\`${show(l.expr)}\` only looks at a GROUP BY column, so it runs before grouping.`)
            below.push({ ...l, expr: substitute(l.expr, keys) })
          } else above.push(l)
        }
        return keepAbove(node({ ...p, input: push(p.input, below) }), above)
      }

      case 'project': {
        // Rewrite each condition in terms of what the columns stand for, and carry on down.
        const stands = new Map(p.items.map((i) => [i.id, i.expr]))
        return node({ ...p, input: push(p.input, loose.map((l) => ({ ...l, expr: substitute(l.expr, stands) }))) })
      }

      case 'apply': {
        // Only conditions that use the subquery's answer have to wait for it.
        const waits = (l: Loose) => columnsOf(l.expr).has(p.id)
        return keepAbove(node({ ...p, input: push(p.input, loose.filter((l) => !waits(l))), sub: push(p.sub, []) }), loose.filter(waits))
      }

      case 'window': {
        // Dropping whole partitions is fine. Dropping rows inside one would change the ranks and totals of the others.
        const plain = new Set(p.partition.flatMap((e) => (e.kind === 'col' ? [e.id] : [])))
        const [below, above]: [Loose[], Loose[]] = [[], []]
        for (const l of loose) (columnsOf(l.expr).size && within(columnsOf(l.expr), plain) ? below : above).push(l)
        for (const l of below) ctx.note(`\`${show(l.expr)}\` keeps or drops whole partitions, so it runs before the window function.`)
        return keepAbove(node({ ...p, input: push(p.input, below) }), above)
      }

      case 'append': case 'setOp': {
        const into = (side: Plan) => {
          const from = schema(side)
          const stands = new Map(p.cols.map((id, i): [string, Expr] => [id, { kind: 'col', id: from[i], name: from[i], type: 'NULL' }]))
          return push(side, loose.map((l) => ({ ...l, expr: substitute(l.expr, stands) })))
        }
        return node({ ...p, left: into(p.left), right: into(p.right) })
      }

      case 'distinct': case 'sort': return node({ ...p, input: push(p.input, loose) })

      default: return keepAbove(mapInputs(p, (c) => push(c, [])), loose)
    }
  }
  return push(plan, [])
}

const named = (p: { table: string; alias: string }) => (p.table === p.alias ? p.table : `${p.table} (${p.alias})`)

// ── 4. indexes ─────────────────────────────────────────────────────

/** The index scans that would answer part of this scan's filter with this column's index. */
function indexScansOn(scan: Scan, column: string): IndexScan[] {
  const { table, alias, cols } = scan
  const id = `${alias}.${column}`
  const parts = splitAnd(scan.filter)
  const make = (used: Expr[], how: Pick<IndexScan, 'lo' | 'hi' | 'points'>) =>
    node({ op: 'indexScan', table, alias, cols, column, cond: joinAnd(used), reverse: false, filter: joinAnd(parts.filter((c) => !used.includes(c))), ...how })
  const options: IndexScan[] = []

  // =, <, <=, > and >= make one range
  let lo: Bound | undefined
  let hi: Bound | undefined
  const used: Expr[] = []
  for (const part of parts) {
    const cmp = columnVsConstant(part)
    if (!cmp || cmp.col.id !== id || cmp.op === '<>') continue
    const wantsLo = cmp.op === '=' || cmp.op[0] === '>'
    const wantsHi = cmp.op === '=' || cmp.op[0] === '<'
    if ((wantsLo && lo) || (wantsHi && hi)) continue
    const bound = { value: cmp.constant, open: cmp.op === '<' || cmp.op === '>' }
    if (wantsLo) lo = bound
    if (wantsHi) hi = bound
    used.push(part)
  }
  if (used.length) options.push(make(used, { lo, hi }))

  // IN makes a handful of separate lookups
  for (const part of parts) {
    if (part.kind === 'in' && !part.negated && part.arg.kind === 'col' && part.arg.id === id && !part.list.some((e) => columnsOf(e).size)) {
      options.push(make([part], { points: part.list }))
    }
  }
  return options
}

const splitOr = (e: Expr): Expr[] => (e.kind === 'bin' && e.op === 'OR' ? [...splitOr(e.left), ...splitOr(e.right)] : [e])

/** `a OR b` can use indexes too, as long as there's one for every part. */
function indexUnionOn(scan: Scan, ctx: Context): IndexUnion | null {
  const { table, alias, cols, filter } = scan
  const cheapest = (part: Expr): IndexRange | null => {
    const options = ctx.catalog.indexes.filter((i) => i.table === table).flatMap((i) => indexScansOn({ ...scan, filter: part }, i.column))
    if (!options.length) return null
    const { column, cond, lo, hi, points } = options.reduce((a, b) => (ctx.est.total(b) < ctx.est.total(a) ? b : a))
    return { column, cond, lo, hi, points }
  }
  for (const part of splitAnd(filter)) {
    const sides = splitOr(part)
    if (sides.length < 2) continue
    const ranges = sides.map(cheapest)
    if (ranges.every((r) => r !== null)) return node({ op: 'indexUnion', table, alias, cols, ranges, filter: filter! })
  }
  return null
}

function useIndexes(plan: Plan, ctx: Context): Plan {
  const visit = (p: Plan): Plan => {
    if (p.op !== 'scan') return mapInputs(p, visit)
    let best: Scan | IndexScan | IndexUnion = p
    let cost = ctx.est.total(p)
    for (const index of ctx.catalog.indexes) {
      if (index.table !== p.table) continue
      for (const option of indexScansOn(p, index.column)) {
        const price = ctx.est.total(option)
        if (price < cost) [best, cost] = [option, price]
      }
    }
    const union = indexUnionOn(p, ctx)
    if (union && ctx.est.total(union) < cost) best = union
    if (best.op === 'indexUnion') ctx.note(`Each part of an OR is looked up in its own index: ${best.ranges.map((r) => `\`${show(r.cond!)}\``).join(', ')}. Rows found twice are kept once.`)
    if (best.op === 'indexScan') ctx.note(`The index on ${p.table}.${best.column} finds \`${show(best.cond!)}\` without reading the whole table.`)
    return best
  }
  return visit(plan)
}

// ── 5. join algorithms ─────────────────────────────────────────────

interface Priced {
  plan: Join
  /** Work of the join itself, on top of producing its inputs. */
  work: number
  /** The part of that work that comes before the first row, such as filling a hash table. */
  startup: number
  /** An index join never reads its right input, so that input's cost doesn't count. */
  skipsRight: boolean
}

/** Every way to join these two inputs in this order, with its price. */
function joinOptions(left: Plan, right: Plan, type: Join['type'], conditions: Expr[], rows: { left: number; right: number }, ctx: Context, pair?: Join['pair']): Priced[] {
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

  const base = { op: 'join' as const, type, left, right, on, ...(pair && { pair }) }
  const options: Priced[] = [
    { plan: node({ ...base, algo: 'nested', keys: [], residual: null }), work: ctx.est.pairs(type, rows.left, rows.right, ctx.est.selectivity(on)), startup: 0, skipsRight: false },
  ]
  if (!ctx.enabled('algorithm')) return options

  if (equalities.length) {
    const residual = joinAnd(conditions.filter((c) => !equalities.some((e) => e.expr === c)))
    const candidates = equalities.reduce((n, k) => n * ctx.est.keySelectivity(k.left, k.right), rows.left * rows.right)
    const keys = equalities.map(({ left, right }) => ({ left, right }))
    options.push({ plan: node({ ...base, algo: 'hash', keys, residual }), work: rows.left + rows.right + ctx.est.hashCandidates(type, rows.left, candidates, !!residual), startup: rows.right, skipsRight: false })
  }
  // A full join has to find the right rows nobody matched, and lookups never see those.
  if (ctx.enabled('index') && type !== 'full' && (right.op === 'scan' || right.op === 'indexScan' || right.op === 'indexUnion')) {
    for (const k of equalities) {
      if (k.right.kind !== 'col') continue
      const column = k.right.id.slice(right.alias.length + 1)
      if (!ctx.catalog.findIndex(right.table, column)) continue
      const filter = right.op !== 'indexScan' ? right.filter : joinAnd([...splitAnd(right.cond), ...splitAnd(right.filter)])
      const lookup: Lookup = node({ op: 'lookup', table: right.table, alias: right.alias, cols: right.cols, column, key: k.left, filter })
      const residual = joinAnd(conditions.filter((c) => c !== k.expr))
      const work = rows.left + ctx.est.indexJoinCost(rows.left, lookup, type).lookups
      options.push({ plan: node({ ...base, algo: 'index', right: lookup, keys: [{ left: k.left, right: k.right }], residual }), work, startup: 0, skipsRight: true })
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
    const best = cheapest(joinOptions(q.left, q.right, q.type, splitAnd(q.on), rows, ctx, q.pair), ctx.est.total(q.right)).plan
    if (best.algo !== 'nested' && best.type !== 'inner' && best.type !== 'left' && best.type !== 'full') {
      ctx.note(`\`${show(best.on!)}\` is checked with ${best.algo === 'hash' ? 'a hash table' : 'an index'} instead of by comparing every pair.`)
      return best
    }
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
    if (!isPlainJoin(p)) return mapInputs(p, visit)
    const { leaves, conditions } = joinBlock(p, visit, ctx)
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

/** An inner join that can be moved around freely. */
const isPlainJoin = (p: Plan): p is Join => p.op === 'join' && p.type === 'inner' && !p.pair

/** A run of inner joins is really one set of tables and one set of conditions. Outer joins stay put, as single inputs. */
function joinBlock(p: Join, leaf: (p: Plan) => Plan, ctx: Context): { leaves: Plan[]; conditions: Expr[] } {
  const leaves: Plan[] = []
  const conditions: Expr[] = []
  const collect = (q: Plan) => {
    if (isPlainJoin(q)) {
      collect(q.left)
      collect(q.right.op === 'lookup' ? unlookup(q.right, ctx) : q.right)
      conditions.push(...splitAnd(q.on))
    } else leaves.push(leaf(q))
  }
  collect(p)
  return { leaves, conditions }
}

const order = (p: Plan): string[] => {
  if (p.op === 'scan' || p.op === 'indexScan' || p.op === 'indexUnion' || p.op === 'lookup') return [p.alias]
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
    if (!isPlainJoin(q)) return leaves[next++]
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
 *
 * With `lead`, leaves[lead.first] has to stay at the front, because its rows come in a useful order, and only
 * `lead.share` of the result will be asked for. Work done row by row shrinks with it. Filling hash tables doesn't.
 */
function searchOrders(leaves: Plan[], conditions: Expr[], ctx: Context, lead?: { first: number; share: number }): Plan {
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
  const front = lead ? 1 << lead.first : 0
  leaves.forEach((plan, i) => (best[1 << i] = { plan, cost: ctx.est.total(plan) * (lead?.first === i ? lead.share : 1), rows: rowsOf(plan, ctx) }))

  for (let set = 1; set <= all; set++) {
    if (best[set]) continue // a single table
    // The size of a join result doesn't depend on the order it was joined in.
    let rows = 1
    for (let i = 0; i < leaves.length; i++) if (set & (1 << i)) rows *= best[1 << i].rows
    for (const c of wanted) if ((c.mask & ~set) === 0) rows *= c.selectivity

    for (let left = (set - 1) & set; left; left = (left - 1) & set) {
      const right = set ^ left
      if (right & front) continue
      const [l, r] = [best[left], best[right]]
      if (best[set] && l.cost >= best[set].cost) continue
      // Conditions that fit neither side alone are the ones this join has to check.
      const here = wanted.filter((c) => (c.mask & ~set) === 0 && c.mask & left && c.mask & right).map((c) => c.expr)
      for (const o of joinOptions(l.plan, r.plan, 'inner', here, { left: l.rows, right: r.rows }, ctx)) {
        const share = left & front ? lead!.share : 1
        const cost = l.cost + (o.skipsRight ? 0 : r.cost) + o.startup + (o.work - o.startup) * share
        if (!best[set] || cost < best[set].cost) best[set] = { plan: o.plan, cost, rows }
      }
    }
  }
  return best[all].plan
}

// ── 7. order from an index ─────────────────────────────────────────

/**
 * Find the table a sort key comes from, following only operators that keep rows in order, and read it through
 * the index on that column instead. Returns null if there's no such table or index.
 * With `lookups`, joins on the way use an index where they can. When a LIMIT stops the reading early,
 * a few lookups beat building a hash table of everything.
 */
function inOrder(plan: Plan, keys: SortKey[], lookups: boolean, ctx: Context): Plan | null {
  const [{ expr: key, desc }, ...rest] = keys
  if (key.kind !== 'col') return null
  const visit = (p: Plan): Plan | null => {
    switch (p.op) {
      case 'scan': case 'indexScan': case 'indexUnion': {
        const column = key.id.slice(p.alias.length + 1)
        const stats = ctx.catalog.tables.get(p.table)!.stats.get(column)
        if (!schema(p).includes(key.id) || !stats || !ctx.catalog.findIndex(p.table, column)) return null
        const { table, alias, cols } = p
        const filter = joinAnd([...splitAnd(p.op === 'indexScan' ? p.cond : null), ...splitAnd(p.filter)])
        const bounded = indexScansOn({ op: 'scan', uid: 0, table, alias, cols, filter }, column)[0]
        // NULLs aren't in the tree, so reading all of it would lose them. A condition on the column has ruled them out already.
        if (!bounded && stats.nullFraction > 0) return null
        // More sort keys only matter where the first one ties. In a column of unique values, nothing does.
        if (rest.length && (stats.distinct < ctx.catalog.tables.get(table)!.count || plan !== p)) return null
        return bounded ? { ...bounded, reverse: desc } : node({ op: 'indexScan', table, alias, cols, column, cond: null, reverse: desc, filter })
      }
      case 'join': {
        // Each algorithm works through its left input in order. A full join adds leftovers at the end.
        const left = p.type !== 'full' && visit(p.left)
        if (!left) return null
        const byIndex = lookups && p.algo !== 'index'
          ? joinOptions(left, p.right, p.type, splitAnd(p.on), { left: rowsOf(left, ctx), right: rowsOf(p.right, ctx) }, ctx, p.pair).find((o) => o.plan.algo === 'index')
          : null
        return byIndex?.plan ?? node({ ...p, left })
      }
      case 'apply': case 'filter': {
        const input = visit(p.input)
        return input && node({ ...p, input })
      }
      default: return null
    }
  }
  return visit(plan)
}

/**
 * The same idea when the sorted column isn't in the first table: look for the best join order that starts with it.
 * It may cost more in total, and still win because a LIMIT stops it early.
 */
function leadWithOrder(plan: Plan, keys: SortKey[], limit: number, ctx: Context): Plan | null {
  const [{ expr: key }] = keys
  if (keys.length > 1 || !ctx.enabled('reorder')) return null
  const visit = (p: Plan): Plan | null => {
    if (p.op === 'apply' || p.op === 'filter') {
      const input = visit(p.input)
      return input && node({ ...p, input })
    }
    if (!isPlainJoin(p)) return null
    const { leaves, conditions } = joinBlock(p, (q) => q, ctx)
    const first = leaves.findIndex((l) => key.kind === 'col' && schema(l).includes(key.id))
    const leaf = first >= 0 && leaves.length <= MAX_REORDER ? inOrder(leaves[first], keys, false, ctx) : null
    if (!leaf) return null
    const share = Math.min(1, limit / Math.max(1, rowsOf(plan, ctx)))
    return searchOrders(leaves.with(first, leaf), conditions, ctx, { first, share })
  }
  return visit(plan)
}

function skipSorts(plan: Plan, ctx: Context): Plan {
  const visit = (p: Plan): Plan => {
    const sort: Sort | null = p.op === 'sort' ? p : p.op === 'limit' && p.input.op === 'sort' ? p.input : null
    const inputs = sort ? [
      inOrder(sort.input, sort.keys, false, ctx), inOrder(sort.input, sort.keys, true, ctx),
      leadWithOrder(sort.input, sort.keys, p.op === 'limit' ? p.limit + p.offset : Infinity, ctx),
    ] : []
    const options = inputs.flatMap((input): Plan[] => (input ? [p.op === 'limit' ? node({ ...p, input }) : input] : []))
    if (sort && options.length) {
      const next = options.reduce((a, b) => (ctx.est.total(b) < ctx.est.total(a) ? b : a))
      const heap = p.op === 'limit' && p.limit < Number.MAX_SAFE_INTEGER && ctx.enabled('topN') ? topN(p, sort) : p
      if (ctx.est.total(next) < Math.min(ctx.est.total(p), ctx.est.total(heap))) {
        const { expr, desc } = sort.keys[0]
        if (order(sort.input).join() !== order(next).join()) ctx.note(`The joins now start from ${order(next)[0]}, so its order carries through to the end.`)
        ctx.note(`The index on \`${show(expr)}\` is already in ${desc ? 'order, so reading it backwards gives' : 'order, so reading it from the start gives'} sorted rows.${p.op === 'limit' ? ` Reading stops after ${p.limit + p.offset}.` : ''}`)
        return mapInputs(next, visit)
      }
    }
    return mapInputs(p, visit)
  }
  return visit(plan)
}

const topN = (p: Limit, sort: Sort) => node({ op: 'topN', input: sort.input, keys: sort.keys, limit: p.limit, offset: p.offset })

// ── 8. ORDER BY + LIMIT ────────────────────────────────────────────

function sortWithLimit(plan: Plan, ctx: Context): Plan {
  const visit = (p: Plan): Plan => {
    if (p.op === 'limit' && p.input.op === 'sort') {
      const { limit, offset } = p
      const heap = topN(p, p.input)
      if (ctx.est.total(heap) > ctx.est.total(p)) return mapInputs(p, visit) // keeping nearly every row is no cheaper than sorting
      ctx.note(`Only ${limit + offset} row${limit + offset === 1 ? '' : 's'} have to be kept in order, instead of sorting every row.`)
      return mapInputs(heap, visit)
    }
    return mapInputs(p, visit)
  }
  return visit(plan)
}

// ── 9. columns ─────────────────────────────────────────────────────

function pruneColumns(plan: Plan, ctx: Context): Plan {
  const columns = (...exprs: (Expr | null)[]) => union(...exprs.map((e) => (e ? columnsOf(e) : new Set<string>())))
  /** `needed` is what the operators above still use. Null means everything, in this exact order. */
  const visit = (p: Plan, wanted: Set<string> | null): Plan => {
    const needed = wanted ?? new Set(schema(p))
    switch (p.op) {
      // These hand on their rows as they are, so there's nothing to leave behind.
      case 'single': case 'values': case 'working': return p
      case 'recursive': return node({ ...p, base: visit(p.base, null), step: visit(p.step, null) })
      case 'write': return node({ ...p, input: visit(p.input, null) })
      case 'scan': case 'indexScan': case 'indexUnion': case 'lookup': case 'empty': {
        const cols = p.cols.filter((c) => needed.has(c))
        if (cols.length === p.cols.length) return p
        const real = (all: string[]) => all.filter((c) => !c.endsWith(ROW)).length
        if (p.op !== 'empty') ctx.note(`${named(p)}: ${real(cols)} of ${real(p.cols)} columns kept.`)
        return node({ ...p, cols })
      }
      case 'join': {
        const pairNeeds = (p.pair ?? []).flatMap((s) => [s.arg, ...s.outer.map((o) => o.expr)])
        const down = union(needed, columns(p.on, p.residual, ...p.keys.flatMap((k) => [k.left, k.right]), ...pairNeeds))
        // An index join has already matched the key inside the tree, so the inner copy isn't needed above.
        const right = p.algo === 'index' ? union(needed, columns(p.residual, ...pairNeeds)) : down
        const pair = p.pair && { pair: p.pair.map((s) => ({ ...s, sub: visit(s.sub, s.mode === 'exists' ? new Set() : null) })) }
        return node({ ...p, left: visit(p.left, down), right: visit(p.right, right), ...pair })
      }
      case 'filter': return node({ ...p, input: visit(p.input, union(needed, columns(p.pred))) })
      case 'project': {
        const items = p.items.filter((i) => needed.has(i.id))
        return node({ ...p, items, input: visit(p.input, columns(...items.map((i) => i.expr))) })
      }
      case 'aggregate': {
        const aggs = p.aggs.filter((a) => needed.has(a.id))
        return node({ ...p, aggs, input: visit(p.input, columns(...p.keys.map((k) => k.expr), ...aggs.flatMap((a) => [a.arg, ...(a.order ?? []).map((o) => o.expr)]))) })
      }
      case 'window': {
        const fns = p.fns.filter((f) => needed.has(f.id))
        if (!fns.length) return ctx.note(`Nothing uses \`${p.fns[0].text}\`, so it's never worked out.`), visit(p.input, wanted)
        return node({ ...p, fns, input: visit(p.input, union(needed, columns(...p.partition, ...p.order.map((k) => k.expr), ...fns.flatMap((f) => f.args)))) })
      }
      case 'apply': {
        if (!needed.has(p.id)) return ctx.note(`Nothing uses \`${p.text}\`, so it never runs.`), visit(p.input, wanted)
        return node({ ...p, input: visit(p.input, union(needed, columns(p.arg, ...p.outer.map((o) => o.expr)))), sub: visit(p.sub, p.mode === 'exists' ? new Set() : null) })
      }
      case 'append': case 'setOp': return node({ ...p, left: visit(p.left, null), right: visit(p.right, null) })
      case 'sort': case 'topN': return node({ ...p, input: visit(p.input, union(needed, columns(...p.keys.map((k) => k.expr)))) })
      case 'distinct': return node({ ...p, input: visit(p.input, null) })
      case 'limit': return node({ ...p, input: visit(p.input, needed) })
    }
  }
  return visit(plan, null)
}
