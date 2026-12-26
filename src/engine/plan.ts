import type { AggFn, Expr } from './ast.ts'

/** One aggregate to compute, and the column id its result is stored under. */
export interface AggSpec {
  id: string
  fn: AggFn
  arg: Expr | null
  distinct: boolean
}

export interface SortKey {
  expr: Expr
  desc: boolean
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
  cond: Expr
  lo?: Bound
  hi?: Bound
  filter: Expr | null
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

export interface Join extends Base {
  op: 'join'
  type: 'inner' | 'left'
  algo: 'nested' | 'hash' | 'index'
  left: Plan
  right: Plan
  /** The full join condition. */
  on: Expr | null
  /** For hash joins: the pairs of expressions that must be equal. */
  keys: { left: Expr; right: Expr }[]
  /** For hash and index joins: what still has to be checked on each candidate pair. */
  residual: Expr | null
}

export interface Filter extends Base { op: 'filter'; input: Plan; pred: Expr }
export interface Aggregate extends Base { op: 'aggregate'; input: Plan; keys: { id: string; expr: Expr }[]; aggs: AggSpec[] }
export interface Project extends Base { op: 'project'; input: Plan; items: { id: string; name: string; expr: Expr }[] }
export interface Distinct extends Base { op: 'distinct'; input: Plan }
export interface Sort extends Base { op: 'sort'; input: Plan; keys: SortKey[] }
export interface TopN extends Base { op: 'topN'; input: Plan; keys: SortKey[]; limit: number; offset: number }
export interface Limit extends Base { op: 'limit'; input: Plan; limit: number; offset: number }
/** Produces no rows. Used when a condition can never be true. */
export interface Empty extends Base { op: 'empty'; cols: string[] }

export type Plan = Scan | IndexScan | Lookup | Join | Filter | Aggregate | Project | Distinct | Sort | TopN | Limit | Empty

type WithoutUid<T> = T extends unknown ? Omit<T, 'uid'> : never

let counter = 0
export function node<T extends WithoutUid<Plan>>(fields: T): T & Base {
  return { ...fields, uid: ++counter }
}

/** The column ids a node produces, in order. Table columns are `alias.column`; computed ones start with `#`. */
export function schema(p: Plan): string[] {
  switch (p.op) {
    case 'scan': case 'indexScan': case 'lookup': case 'empty': return p.cols
    case 'join': return [...schema(p.left), ...schema(p.right)]
    case 'aggregate': return [...p.keys.map((k) => k.id), ...p.aggs.map((a) => a.id)]
    case 'project': return p.items.map((i) => i.id)
    default: return schema(p.input)
  }
}

export function inputs(p: Plan): Plan[] {
  switch (p.op) {
    case 'scan': case 'indexScan': case 'lookup': case 'empty': return []
    case 'join': return [p.left, p.right]
    default: return [p.input]
  }
}

/** Rebuild a node with `f` applied to each input. Every rebuilt node gets a fresh uid. */
export function mapInputs(p: Plan, f: (child: Plan) => Plan): Plan {
  switch (p.op) {
    case 'scan': case 'indexScan': case 'lookup': case 'empty': return node(p)
    case 'join': return node({ ...p, left: f(p.left), right: f(p.right) })
    default: return node({ ...p, input: f(p.input) })
  }
}

export function* walk(p: Plan): Generator<Plan> {
  yield p
  for (const child of inputs(p)) yield* walk(child)
}

/** The table aliases that feed a node. */
export function aliasesOf(p: Plan): Set<string> {
  const out = new Set<string>()
  for (const n of walk(p)) if (n.op === 'scan' || n.op === 'indexScan' || n.op === 'lookup') out.add(n.alias)
  if (p.op === 'empty') for (const c of p.cols) out.add(c.slice(0, c.indexOf('.')))
  return out
}
