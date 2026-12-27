import type { AggFn, Expr, Frame, Subquery } from './ast.ts'

/** One aggregate to compute, and the column id its result is stored under. */
export interface AggSpec {
  id: string
  /** The SQL it came from, such as COUNT(*). */
  text: string
  fn: AggFn
  arg: Expr | null
  distinct: boolean
  /** For PERCENTILE, from 0 to 1 */
  fraction?: number
  /** For GROUP_CONCAT */
  separator?: string
  order?: SortKey[]
}

export interface WindowSpec {
  id: string
  text: string
  fn: string
  args: Expr[]
  frame: Frame
}

export interface SortKey {
  expr: Expr
  desc: boolean
  nulls?: 'first' | 'last'
}

export interface Bound {
  value: Expr
  open: boolean
}

interface Base {
  /** Unique within a query's trace, so a node can be matched to its run-time counters. */
  uid: number
}

/** Reads a table. `cols` are the columns it hands on, as `alias.column` ids. */
export interface Scan extends Base {
  op: 'scan'
  table: string
  alias: string
  cols: string[]
  filter: Expr | null
}

/** Walks a B+ tree to the matching rows. `cond` is what the tree answers; `filter` is checked per row. */
export interface IndexScan extends Base {
  op: 'indexScan'
  table: string
  alias: string
  cols: string[]
  column: string
  /** Null when the index is only used for its order. */
  cond: Expr | null
  lo?: Bound
  hi?: Bound
  /** For IN: the separate values to look up, instead of one range. */
  points?: Expr[]
  /** Read from the largest key down. */
  reverse: boolean
  filter: Expr | null
}

/** What an index is asked for: a range, or separate values. */
export interface IndexRange {
  column: string
  cond: Expr | null
  lo?: Bound
  hi?: Bound
  points?: Expr[]
}

/** Answers `a OR b` by asking an index for each part and leaving out rows that were already found. */
export interface IndexUnion extends Base {
  op: 'indexUnion'
  table: string
  alias: string
  cols: string[]
  ranges: IndexRange[]
  /** The whole condition, checked again on every row, because an index may only know part of it. */
  filter: Expr
}

/** The inner side of an index join: one tree lookup for every row from the outer side. */
export interface Lookup extends Base {
  op: 'lookup'
  table: string
  alias: string
  cols: string[]
  column: string
  key: Expr
  filter: Expr | null
}

/**
 * `semi` keeps the left rows that have a match and `anti` the ones that don't. Neither adds columns.
 * A RIGHT JOIN is stored as a left join with its inputs swapped.
 */
export type JoinType = 'inner' | 'left' | 'full' | 'semi' | 'anti'

export interface Join extends Base {
  op: 'join'
  type: JoinType
  algo: 'nested' | 'hash' | 'index'
  left: Plan
  right: Plan
  /** The full join condition. */
  on: Expr | null
  /** For hash joins: the pairs of expressions that must be equal. */
  keys: { left: Expr; right: Expr }[]
  /** For hash and index joins: what still has to be checked on each candidate pair. */
  residual: Expr | null
  /** Subqueries in ON that need a row from both sides, so they run for each pair. */
  pair?: SubPlan[]
}

/** A subquery inside an expression. Its answer is known as the column `id`. */
export interface SubPlan {
  sub: Plan
  id: string
  mode: Subquery['mode']
  /** For IN: the value to look for. */
  arg: Expr | null
  /** What the subquery needs from the current row. */
  outer: { id: string; expr: Expr }[]
  text: string
}

/** Runs a subquery for every input row and adds its result as one more column. */
export interface Apply extends Base, SubPlan {
  op: 'apply'
  input: Plan
  /** Run it a single time and remember the answer. Only right when `outer` is empty. */
  once: boolean
}

export interface Filter extends Base { op: 'filter'; input: Plan; pred: Expr }
export interface Aggregate extends Base { op: 'aggregate'; input: Plan; keys: { id: string; expr: Expr }[]; aggs: AggSpec[] }
/** `as` is set when this is the edge of a subquery in FROM. */
export interface Project extends Base { op: 'project'; input: Plan; items: { id: string; name: string; expr: Expr }[]; as?: string }
export interface Window extends Base { op: 'window'; input: Plan; partition: Expr[]; order: SortKey[]; fns: WindowSpec[] }
export interface Distinct extends Base { op: 'distinct'; input: Plan }
export interface Sort extends Base { op: 'sort'; input: Plan; keys: SortKey[] }
export interface TopN extends Base { op: 'topN'; input: Plan; keys: SortKey[]; limit: number; offset: number }
export interface Limit extends Base { op: 'limit'; input: Plan; limit: number; offset: number }
/** UNION ALL: all rows of one input, then all rows of the other. Columns are matched by position. */
export interface Append extends Base { op: 'append'; left: Plan; right: Plan; cols: string[] }
export interface SetOp extends Base { op: 'setOp'; type: 'intersect' | 'except'; left: Plan; right: Plan; cols: string[] }
/** Produces no rows. Used when a condition can never be true. */
export interface Empty extends Base { op: 'empty'; cols: string[] }
/** One row with no columns: what a SELECT without FROM reads. */
export interface Single extends Base { op: 'single' }
export interface Values extends Base { op: 'values'; cols: string[]; rows: Expr[][] }
/** WITH RECURSIVE: runs `step` on the newest rows, again and again, until it finds nothing new. */
export interface Recursive extends Base { op: 'recursive'; base: Plan; step: Plan; cols: string[]; key: string; name: string; distinct: boolean }
/** The rows the last round of a recursive query produced. */
export interface Working extends Base { op: 'working'; key: string; name: string; cols: string[] }
/**
 * Changes a table. For an insert, each input row is a new row. For an update it's a row number and the new values of
 * `columns`. For a delete it's just a row number.
 */
export interface Write extends Base { op: 'write'; type: 'insert' | 'update' | 'delete'; table: string; input: Plan; columns: string[] }

/** The made-up column a scan can hand on to say which row it read. */
export const ROW = '#row'

export type Plan =
  | Scan | IndexScan | IndexUnion | Lookup | Join | Apply | Filter | Aggregate | Project | Window
  | Distinct | Sort | TopN | Limit | Append | SetOp | Recursive | Working | Values | Empty | Single | Write

type WithoutUid<T> = T extends unknown ? Omit<T, 'uid'> : never

let counter = 0
export function node<T extends WithoutUid<Plan>>(fields: T): T & Base {
  return { ...fields, uid: ++counter }
}

/** The column ids a node produces, in order. Table columns are `alias.column`; computed ones start with `#`. */
export function schema(p: Plan): string[] {
  switch (p.op) {
    case 'scan': case 'indexScan': case 'indexUnion': case 'lookup': case 'empty': case 'append': case 'setOp': case 'recursive': case 'working': case 'values': return p.cols
    case 'single': case 'write': return []
    case 'join': return p.type === 'semi' || p.type === 'anti' ? schema(p.left) : [...schema(p.left), ...schema(p.right)]
    case 'apply': return [...schema(p.input), p.id]
    case 'aggregate': return [...p.keys.map((k) => k.id), ...p.aggs.map((a) => a.id)]
    case 'project': return p.items.map((i) => i.id)
    case 'window': return [...schema(p.input), ...p.fns.map((f) => f.id)]
    default: return schema(p.input)
  }
}

export function inputs(p: Plan): Plan[] {
  switch (p.op) {
    case 'scan': case 'indexScan': case 'indexUnion': case 'lookup': case 'empty': case 'single': case 'values': case 'working': return []
    case 'join': return [p.left, p.right, ...(p.pair ?? []).map((s) => s.sub)]
    case 'append': case 'setOp': return [p.left, p.right]
    case 'recursive': return [p.base, p.step]
    case 'apply': return [p.input, p.sub]
    default: return [p.input]
  }
}

/** Rebuild a node with `f` applied to each input. Every rebuilt node gets a fresh uid. */
export function mapInputs(p: Plan, f: (child: Plan) => Plan): Plan {
  switch (p.op) {
    case 'scan': case 'indexScan': case 'indexUnion': case 'lookup': case 'empty': case 'single': case 'values': case 'working': return node(p)
    case 'join': return node({ ...p, left: f(p.left), right: f(p.right), ...(p.pair && { pair: p.pair.map((s) => ({ ...s, sub: f(s.sub) })) }) })
    case 'recursive': return node({ ...p, base: f(p.base), step: f(p.step) })
    case 'append': case 'setOp': return node({ ...p, left: f(p.left), right: f(p.right) })
    case 'apply': return node({ ...p, input: f(p.input), sub: f(p.sub) })
    default: return node({ ...p, input: f(p.input) })
  }
}

/** Rebuild a node with `f` applied to each expression it holds, but not to its inputs. */
export function mapExprs(p: Plan, f: (e: Expr) => Expr): Plan {
  const maybe = (e: Expr | null) => e && f(e)
  const bound = (b: Bound | undefined) => b && { ...b, value: f(b.value) }
  const keys = (all: SortKey[]) => all.map((k) => ({ ...k, expr: f(k.expr) }))
  const range = <T extends IndexRange>(r: T): T => ({ ...r, cond: maybe(r.cond), lo: bound(r.lo), hi: bound(r.hi), points: r.points?.map(f) })
  const uses = <T extends SubPlan>(s: T): T => ({ ...s, arg: maybe(s.arg), outer: s.outer.map((o) => ({ ...o, expr: f(o.expr) })) })
  switch (p.op) {
    case 'scan': return { ...p, filter: maybe(p.filter) }
    case 'indexScan': return { ...range(p), filter: maybe(p.filter) }
    case 'indexUnion': return { ...p, ranges: p.ranges.map(range), filter: f(p.filter) }
    case 'values': return { ...p, rows: p.rows.map((row) => row.map(f)) }
    case 'lookup': return { ...p, key: f(p.key), filter: maybe(p.filter) }
    case 'join': return { ...p, on: maybe(p.on), residual: maybe(p.residual), keys: p.keys.map((k) => ({ left: f(k.left), right: f(k.right) })), ...(p.pair && { pair: p.pair.map(uses) }) }
    case 'apply': return uses(p)
    case 'filter': return { ...p, pred: f(p.pred) }
    case 'project': return { ...p, items: p.items.map((i) => ({ ...i, expr: f(i.expr) })) }
    case 'aggregate': return { ...p, keys: p.keys.map((k) => ({ ...k, expr: f(k.expr) })), aggs: p.aggs.map((a) => ({ ...a, arg: maybe(a.arg), ...(a.order && { order: keys(a.order) }) })) }
    case 'window': return { ...p, partition: p.partition.map(f), order: keys(p.order), fns: p.fns.map((w) => ({ ...w, args: w.args.map(f) })) }
    case 'sort': return { ...p, keys: keys(p.keys) }
    case 'topN': return { ...p, keys: keys(p.keys) }
    default: return p
  }
}

/** Every expression a node holds. */
export function exprsOf(p: Plan): Expr[] {
  const found: Expr[] = []
  mapExprs(p, (e) => (found.push(e), e))
  return found
}

export function* walk(p: Plan): Generator<Plan> {
  yield p
  for (const child of inputs(p)) yield* walk(child)
}

/** The table a column id belongs to. Computed columns have a made-up one, such as `#3`. */
export const ownerOf = (id: string) => id.slice(0, id.indexOf('.'))

/** The tables whose columns a node hands on. */
export function aliasesOf(p: Plan): Set<string> {
  return new Set(schema(p).map(ownerOf))
}
