import type { Expr } from './ast.ts'
import type { Catalog } from './catalog.ts'
import { FUNCTIONS } from './functions.ts'
import { columnsOf, hasOuter, joinAnd, mapChildren, show, splitAnd, substitute } from './expr.ts'
import { aliasesOf, exprsOf, mapExprs, mapInputs, node, schema, walk } from './plan.ts'
import type { Aggregate, Apply, Plan } from './plan.ts'

/**
 * Getting rid of subqueries.
 *
 * As written, a subquery runs again for every row around it. Three things can be done about that:
 *   1. If it doesn't use the outer row, run it once.
 *   2. If it does, turn it into a join: EXISTS and IN become a semi join, NOT EXISTS and a safe NOT IN
 *      become an anti join, and an aggregate per outer row becomes a LEFT JOIN to one grouped table.
 *   3. If it's in FROM, remove its boundary, so filters and join orders can cross it.
 */

interface Context {
  catalog: Catalog
  note: (text: string) => void
  /** The price of a plan once every later rule has had its turn. */
  priced: (plan: Plan) => number
}

type Change = { plan: Plan; note: string }

export function flattenSubqueries(plan: Plan, ctx: Context): Plan {
  const once: string[] = []
  const settle = (p: Plan): Plan => {
    const q = mapInputs(p, settle)
    if (q.op !== 'apply' || q.outer.length) return q
    once.push(q.text)
    return { ...q, once: true }
  }
  plan = settle(plan)

  // A join isn't always better. Finding one customer's average through an index beats averaging everyone.
  // So each change is priced with the rest of the optimizer behind it, and only kept if it pays.
  const rejected = new Set<string>()
  for (;;) {
    const target = [...walk(plan)].find((p): p is Apply => p.op === 'apply' && !rejected.has(p.id))
    if (!target) break
    const change = joinInstead(plan, target, ctx.catalog)
    if (change && ctx.priced(change.plan) < ctx.priced(plan)) {
      plan = change.plan
      ctx.note(change.note)
      const at = once.indexOf(target.text)
      if (at >= 0) once.splice(at, 1)
    } else rejected.add(target.id)
  }
  for (const text of new Set(once)) ctx.note(`\`${text}\` doesn't depend on the row around it, so it runs once instead of once per row.`)
  return mergeProjects(plan, ctx.note)
}

function joinInstead(plan: Plan, target: Apply, catalog: Catalog): Change | null {
  return target.mode === 'scalar' ? groupedJoin(plan, target) : semiJoin(plan, target, catalog)
}

// ── EXISTS, IN and their opposites ─────────────────────────────────

/** Works when the subquery's answer is only used as a condition of its own: `WHERE … AND x IN (…)`. */
function semiJoin(plan: Plan, target: Apply, catalog: Catalog): Change | null {
  let note = ''
  const isAnswer = (e: Expr) => e.kind === 'col' && e.id === target.id
  const replace = (p: Plan): Plan => {
    if (note || p.op !== 'filter') return note ? p : mapInputs(p, replace)
    const parts = splitAnd(p.pred)
    const mine = parts.filter((c) => columnsOf(c).has(target.id))
    const [only] = mine
    const negated = only?.kind === 'not' && isAnswer(only.arg)
    // The answer must sit in the run of subqueries right below this filter, and none of the others may use it.
    const chain: Apply[] = []
    let below = p.input
    for (; below.op === 'apply'; below = below.input) chain.push(below)
    const at = chain.findIndex((a) => a.id === target.id)
    const usable = mine.length === 1 && (negated || isAnswer(only)) && at >= 0 && !chain.slice(0, at).some((a) => exprsOf(a).some((e) => columnsOf(e).has(target.id)))
    const partners = usable && partnersOf(target, negated, catalog)
    if (!partners) return mapInputs(p, replace)

    const kind = target.mode === 'exists' ? 'EXISTS' : 'IN'
    note = negated
      ? `\`NOT ${kind} ${target.text}\` becomes an anti join: keep the rows that find no partner.`
      : `\`${kind} ${target.text}\` becomes a semi join: keep each row that finds a partner, and stop at the first one.`
    let input: Plan = node({
      op: 'join', type: negated ? 'anti' : 'semi', algo: 'nested', left: target.input, right: partners.plan,
      on: joinAnd(partners.on), keys: [], residual: null,
    })
    for (const a of chain.slice(0, at).reverse()) input = node({ ...a, input })
    const pred = joinAnd(parts.filter((c) => c !== only))
    return pred ? node({ op: 'filter', input, pred }) : input
  }
  const next = replace(plan)
  return note ? { plan: next, note } : null
}

/** The rows a subquery offers as partners, and the condition for being one. */
function partnersOf(target: Apply, negated: boolean, catalog: Catalog): { plan: Plan; on: Expr[] } | null {
  let sub = target.sub
  if (target.mode === 'exists') {
    // Which columns there are, their order and repeats make no difference to whether a row exists.
    while (sub.op === 'project' || sub.op === 'sort' || sub.op === 'distinct') sub = sub.input
    const pulled = target.outer.length ? pullOuter(sub, target.outer) : null
    return pulled && pulled.on.length ? pulled : null
  }
  while (sub.op === 'sort' || sub.op === 'distinct') sub = sub.input
  let item: Expr = { kind: 'col', id: schema(sub)[0], name: show(target.arg!), type: target.arg!.type }
  if (sub.op === 'project') {
    item = sub.items[0].expr
    sub = sub.input
  }
  if (hasOuter(item)) return null
  const pulled = pullOuter(sub, target.outer)
  if (!pulled) return null
  if (negated) {
    // `x NOT IN (…, NULL)` is never true, which an anti join can't express. It's only safe with no NULLs on either side.
    if (!neverNull(target.arg!, neverNullIds(target.input, catalog)) || !neverNull(item, neverNullIds(pulled.plan, catalog))) return null
  }
  return { plan: pulled.plan, on: [{ kind: 'bin', op: '=', left: target.arg!, right: item, type: 'BOOLEAN' }, ...pulled.on] }
}

/**
 * Take every condition that mentions the outer row out of a subquery, so the subquery can stand on its own.
 * Gives up with null if the outer row is used anywhere a condition can't be lifted out of.
 */
function pullOuter(plan: Plan, outer: Apply['outer']): { plan: Plan; on: Expr[] } | null {
  const inner = new Map(outer.map((o) => [o.id, o.expr]))
  const mentions = (e: Expr): boolean => (e.kind === 'outer' ? inner.has(e.id) : false) || (e.kind !== 'outer' && childrenSome(e, mentions))
  const free = (p: Plan) => ![...walk(p)].some((n) => exprsOf(n).some(mentions))
  const reveal = (e: Expr): Expr => (e.kind === 'outer' ? inner.get(e.id) ?? e : mapChildren(e, reveal))
  const on: Expr[] = []
  const split = (e: Expr | null) => {
    const parts = splitAnd(e)
    on.push(...parts.filter(mentions).map(reveal))
    return joinAnd(parts.filter((c) => !mentions(c)))
  }

  const pull = (p: Plan): Plan | null => {
    switch (p.op) {
      case 'filter': {
        const input = pull(p.input)
        if (!input) return null
        const pred = split(p.pred)
        return pred ? node({ op: 'filter', input, pred }) : input
      }
      case 'join': {
        if (p.type === 'full' || p.pair) return free(p) ? p : null
        // Only the side that can't lose rows to NULL filling can have conditions lifted out of it.
        const left = pull(p.left)
        const right = p.type === 'inner' ? pull(p.right) : free(p.right) ? p.right : null
        if (!left || !right) return null
        if (p.type !== 'inner') return p.on && mentions(p.on) ? null : node({ ...p, left, right })
        return node({ ...p, left, right, on: split(p.on) })
      }
      case 'apply': {
        if (!free(p.sub) || exprsOf(p).some(mentions)) return null
        const input = pull(p.input)
        return input && node({ ...p, input })
      }
      default: return free(p) ? p : null
    }
  }
  const pulled = pull(plan)
  return pulled && { plan: pulled, on }
}

function childrenSome(e: Expr, test: (c: Expr) => boolean) {
  let found = false
  mapChildren(e, (c) => ((found ||= test(c)), c))
  return found
}

// ── one aggregate per outer row ────────────────────────────────────

/** `(SELECT AVG(x) FROM t WHERE t.key = outer.key)` becomes a LEFT JOIN to `SELECT key, AVG(x) … GROUP BY key`. */
function groupedJoin(plan: Plan, target: Apply): Change | null {
  const { sub, outer } = target
  if (!outer.length || sub.op !== 'project' || sub.input.op !== 'aggregate' || sub.input.keys.length) return null
  const total: Aggregate = sub.input
  const [{ expr }] = sub.items
  if (hasOuter(expr) || total.aggs.some((a) => a.arg && hasOuter(a.arg))) return null
  const pulled = pullOuter(total.input, outer)
  if (!pulled?.on.length) return null

  // Every lifted condition has to say which group belongs to the outer row: `inner = outer`.
  const own = aliasesOf(pulled.plan)
  const isOwn = (e: Expr) => {
    const columns = [...columnsOf(e)]
    return columns.length > 0 && columns.every((c) => own.has(c.slice(0, c.indexOf('.'))))
  }
  const isForeign = (e: Expr) => [...columnsOf(e)].every((c) => !own.has(c.slice(0, c.indexOf('.'))))
  const owner = total.aggs[0]?.id.split('.')[0]
  if (!owner) return null
  const keys = new Map<string, { id: string; expr: Expr }>()
  const on: Expr[] = []
  for (const c of pulled.on) {
    if (c.kind !== 'bin' || c.op !== '=') return null
    const [mine, theirs] = isOwn(c.left) && isForeign(c.right) ? [c.left, c.right] : isOwn(c.right) && isForeign(c.left) ? [c.right, c.left] : []
    if (!mine || !theirs) return null
    const id = mine.kind === 'col' ? mine.id : `${owner}.key.${show(mine)}`
    keys.set(id, { id, expr: mine })
    on.push({ kind: 'bin', op: '=', left: { kind: 'col', id, name: show(mine), type: mine.type }, right: theirs, type: 'BOOLEAN' })
  }
  const grouped = node({ op: 'aggregate', input: pulled.plan, keys: [...keys.values()], aggs: total.aggs })

  // An outer row with no group gets NULLs from the LEFT JOIN. That's right for every aggregate but COUNT, which should be 0.
  const counts = new Map(total.aggs.filter((a) => a.fn === 'COUNT').map((a): [string, Expr] => [
    a.id, { kind: 'func', name: 'COALESCE', args: [{ kind: 'col', id: a.id, name: a.text, type: 'INTEGER' }, { kind: 'lit', value: 0, type: 'INTEGER' }], type: 'INTEGER' },
  ]))
  const answer = new Map([[target.id, substitute(expr, counts)]])
  const replace = (p: Plan): Plan => {
    if (p.op === 'apply' && p.id === target.id) return node({ op: 'join', type: 'left', algo: 'nested', left: p.input, right: grouped, on: joinAnd(on), keys: [], residual: null })
    return mapExprs(mapInputs(p, replace), (e) => substitute(e, answer))
  }
  return {
    plan: replace(plan),
    note: `\`${target.text}\` becomes a join: work out the answer for every ${[...keys.values()].map((k) => `\`${show(k.expr)}\``).join(' and ')} in one pass, then look up the one each row needs.`,
  }
}

// ── subqueries in FROM ─────────────────────────────────────────────

/** Remove projections in the middle of a plan by using what they stand for directly. */
function mergeProjects(plan: Plan, note: (text: string) => void): Plan {
  const stands = new Map<string, Expr>()
  const use = (e: Expr) => substitute(e, stands)

  /** `fixed` means the parent matches columns by position, so this node has to keep its exact shape. */
  const visit = (p: Plan, fixed: boolean, optional: boolean): Plan => {
    const children = (f: boolean): Plan => {
      switch (p.op) {
        case 'join': {
          const [left, right] = [p.type === 'full', p.type !== 'inner' && p.type !== 'semi']
          return node({ ...p, left: visit(p.left, false, optional || left), right: visit(p.right, false, optional || right) })
        }
        case 'apply': return node({ ...p, input: visit(p.input, f, optional), sub: visit(p.sub, true, false) })
        case 'append': case 'setOp': return node({ ...p, left: visit(p.left, true, false), right: visit(p.right, true, false) })
        case 'recursive': return node({ ...p, base: visit(p.base, true, false), step: visit(p.step, true, false) })
        case 'distinct': case 'write': return node({ ...p, input: visit(p.input, true, false) })
        // Column order survives these, so if the parent is strict about it they have to be too.
        case 'sort': case 'topN': case 'limit': case 'filter': case 'window': return node({ ...p, input: visit(p.input, f, optional) })
        default: return mapInputs(p, (c) => visit(c, false, false))
      }
    }
    let q = mapExprs(children(fixed), use)
    if (q.op === 'aggregate') {
      // Above a GROUP BY, a key goes by its own id. Follow a renamed column, but stop at anything computed: the group has the value now.
      const keys = q.keys.map((k) => {
        const now = stands.get(k.id)
        if (now?.kind === 'col') return { ...k, id: now.id }
        stands.delete(k.id)
        return k
      })
      q = { ...q, keys }
    }
    if (q.op !== 'project' || fixed) return q
    // Below an outer join, a missing row turns its columns to NULL. That works for columns, but not for constants or COALESCE.
    if (optional && q.items.some((i) => i.expr.kind !== 'col')) return q
    for (const i of q.items) stands.set(i.id, i.expr)
    if (q.as) note(`The edge around \`${q.as}\` is gone, so filters and joins can move across it.`)
    return q.input
  }
  return visit(plan, true, false)
}

// ── NULLs ──────────────────────────────────────────────────────────

function neverNull(e: Expr, ids: ReadonlySet<string>): boolean {
  switch (e.kind) {
    case 'lit': return e.value !== null
    case 'col': return ids.has(e.id)
    case 'neg': case 'cast': return neverNull(e.arg, ids)
    case 'bin': return e.op === 'IS' || e.op === 'IS NOT' || e.op !== '/' && e.op !== '%' && neverNull(e.left, ids) && neverNull(e.right, ids)
    case 'func': return e.name === 'COALESCE' ? e.args.some((a) => neverNull(a, ids)) : !FUNCTIONS[e.name]?.partial && e.args.every((a) => neverNull(a, ids))
    default: return false
  }
}

/** Columns that can't be NULL in a plan's output. Statistics are worked out again after every change, so here they're proof. */
function neverNullIds(p: Plan, catalog: Catalog): Set<string> {
  const of = (q: Plan) => neverNullIds(q, catalog)
  switch (p.op) {
    case 'scan': case 'indexScan': case 'indexUnion': case 'lookup': {
      const { stats } = catalog.tables.get(p.table)!
      return new Set(p.cols.filter((id) => stats.get(id.slice(p.alias.length + 1))?.nullFraction === 0))
    }
    case 'filter': {
      // `x IS NOT NULL` is the usual way to make NOT IN safe.
      const ids = of(p.input)
      for (const c of splitAnd(p.pred)) if (c.kind === 'isnull' && c.negated && c.arg.kind === 'col') ids.add(c.arg.id)
      return ids
    }
    case 'join': return p.type === 'inner' ? new Set([...of(p.left), ...of(p.right)]) : p.type === 'full' ? new Set() : of(p.left)
    case 'project': {
      const ids = of(p.input)
      return new Set(p.items.filter((i) => neverNull(i.expr, ids)).map((i) => i.id))
    }
    case 'aggregate': {
      const ids = of(p.input)
      return new Set([...p.keys.filter((k) => neverNull(k.expr, ids)).map((k) => k.id), ...p.aggs.filter((a) => a.fn === 'COUNT').map((a) => a.id)])
    }
    case 'append': case 'setOp': {
      const [left, right] = [p.left, p.right].map((side) => ({ ids: of(side), cols: schema(side) }))
      return new Set(p.cols.filter((_, i) => left.ids.has(left.cols[i]) && right.ids.has(right.cols[i])))
    }
    case 'empty': case 'single': case 'values': case 'working': case 'recursive': case 'write': return new Set()
    default: return of(p.input)
  }
}
