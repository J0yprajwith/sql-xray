import type { Plan } from './plan.ts'

export type Value = number | string | null
export type Row = readonly Value[]

/** Booleans are stored as 1 / 0 / NULL, the way SQLite does it. */
export type ColType = 'INTEGER' | 'REAL' | 'TEXT' | 'BOOLEAN' | 'NULL'

export type CompareOp = '=' | '<>' | '<' | '<=' | '>' | '>='
export type BinOp = CompareOp | 'IS' | 'IS NOT' | 'AND' | 'OR' | '+' | '-' | '*' | '/' | '%' | '||'
export type AggFn = 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX' | 'GROUP_CONCAT'

export type Expr =
  | { kind: 'lit'; value: Value; type: ColType }
  | { kind: 'col'; id: string; name: string; table?: string; type: ColType; pos?: number; namePos?: number }
  | { kind: 'bin'; op: BinOp; left: Expr; right: Expr; type: ColType; pos?: number }
  | { kind: 'not'; arg: Expr; type: ColType }
  | { kind: 'neg'; arg: Expr; type: ColType }
  | { kind: 'isnull'; arg: Expr; negated: boolean; type: ColType }
  | { kind: 'in'; arg: Expr; list: Expr[]; negated: boolean; type: ColType }
  | { kind: 'like'; arg: Expr; pattern: Expr; negated: boolean; escape?: string; type: ColType }
  | { kind: 'case'; whens: { when: Expr; then: Expr }[]; otherwise: Expr | null; type: ColType }
  | { kind: 'func'; name: string; args: Expr[]; type: ColType; pos?: number }
  | { kind: 'cast'; arg: Expr; type: ColType }
  | { kind: 'agg'; fn: AggFn; arg: Expr | null; distinct: boolean; separator?: string; order?: OrderItem[]; type: ColType; pos?: number }
  | { kind: 'win'; fn: string; args: Expr[]; partition: Expr[]; order: OrderItem[]; frame: Frame | null; type: ColType; pos?: number }
  /** A column of the query around this subquery. It's fixed for as long as the subquery runs once. */
  | { kind: 'outer'; id: string; name: string; type: ColType }
  | Subquery

export interface Subquery {
  kind: 'sub'
  /** (SELECT …) as a value, EXISTS (SELECT …), or arg IN (SELECT …) */
  mode: 'scalar' | 'exists' | 'in'
  arg: Expr | null
  query: Query
  /** The SQL it was written as, for showing in plans. */
  text: string
  type: ColType
  pos?: number
  /** Filled in by the binder. */
  bound?: { id: string; plan: Plan; outer: { id: string; expr: Expr }[] }
}

export interface FrameEdge {
  kind: 'unbounded' | 'preceding' | 'current' | 'following'
  offset: number
}
/** The rows around the current one that a window function looks at. */
export interface Frame {
  unit: 'rows' | 'range' | 'groups'
  start: FrameEdge
  end: FrameEdge
}

export type SelectItem =
  | { kind: 'star'; table?: string; pos: number }
  | { kind: 'expr'; expr: Expr; alias?: string }

export interface TableRef {
  /** A table or WITH name, or null for a subquery in FROM. */
  table: string | null
  query: Query | null
  alias: string
  pos: number
}

export interface JoinClause {
  type: 'inner' | 'left' | 'right' | 'full'
  ref: TableRef
  on: Expr | null
  /** Column names from USING, or 'natural' for every name both sides share. */
  using: string[] | 'natural' | null
}

export interface OrderItem {
  expr: Expr
  desc: boolean
  /** Where NULLs go, if the query says. Otherwise they count as the smallest value. */
  nulls?: 'first' | 'last'
}

export interface Select {
  kind: 'select'
  distinct: boolean
  items: SelectItem[]
  from: TableRef | null
  joins: JoinClause[]
  where: Expr | null
  groupBy: Expr[]
  having: Expr | null
}

/** VALUES (1, 2), (3, 4) */
export interface Values {
  kind: 'values'
  rows: Expr[][]
  pos: number
}

export type SetOperator = 'UNION' | 'UNION ALL' | 'INTERSECT' | 'EXCEPT'

export interface Compound {
  kind: 'compound'
  op: SetOperator
  left: Body
  right: Select | Values
  pos: number
}

export type Body = Compound | Select | Values

export interface CommonTable {
  name: string
  columns: string[] | null
  query: Query
  recursive: boolean
  pos: number
}

/** A whole query: one SELECT, or several combined, with the ORDER BY and LIMIT that apply to the result. */
export interface Query {
  with: CommonTable[]
  body: Body
  orderBy: OrderItem[]
  limit: number | null
  offset: number
}

export type StoredType = 'INTEGER' | 'REAL' | 'TEXT'

export type Statement =
  | { kind: 'query'; query: Query }
  | { kind: 'insert'; table: string; columns: { name: string; pos: number }[] | null; source: Query; pos: number }
  | { kind: 'update'; table: string; alias: string; set: { column: string; value: Expr; pos: number }[]; where: Expr | null; pos: number }
  | { kind: 'delete'; table: string; alias: string; where: Expr | null; pos: number }
  | { kind: 'createTable'; table: string; columns: { name: string; type: StoredType }[] | null; source: Query | null; ifNotExists: boolean; pos: number }
  | { kind: 'dropTable'; table: string; ifExists: boolean; pos: number }
  | { kind: 'createIndex'; table: string; column: string; pos: number; columnPos: number }
  | { kind: 'dropIndex'; name: string; pos: number }

/** An error the person writing the query can act on. `pos` is an offset into the SQL text. */
export class SqlError extends Error {
  pos: number | null
  constructor(message: string, pos: number | null = null) {
    super(message)
    this.name = 'SqlError'
    this.pos = pos
  }
}
