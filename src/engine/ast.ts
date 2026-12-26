export type Value = number | string | null
export type Row = readonly Value[]

/** Booleans are stored as 1 / 0 / NULL, the way SQLite does it. */
export type ColType = 'INTEGER' | 'REAL' | 'TEXT' | 'BOOLEAN' | 'NULL'

export type CompareOp = '=' | '<>' | '<' | '<=' | '>' | '>='
export type BinOp = CompareOp | 'AND' | 'OR' | '+' | '-' | '*' | '/' | '%' | '||'
export type AggFn = 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX'

export type Expr =
  | { kind: 'lit'; value: Value; type: ColType }
  | { kind: 'col'; id: string; name: string; table?: string; type: ColType; pos?: number; namePos?: number }
  | { kind: 'bin'; op: BinOp; left: Expr; right: Expr; type: ColType; pos?: number }
  | { kind: 'not'; arg: Expr; type: ColType }
  | { kind: 'neg'; arg: Expr; type: ColType }
  | { kind: 'isnull'; arg: Expr; negated: boolean; type: ColType }
  | { kind: 'in'; arg: Expr; list: Expr[]; negated: boolean; type: ColType }
  | { kind: 'like'; arg: Expr; pattern: Expr; negated: boolean; type: ColType }
  | { kind: 'case'; whens: { when: Expr; then: Expr }[]; otherwise: Expr | null; type: ColType }
  | { kind: 'func'; name: string; args: Expr[]; type: ColType; pos?: number }
  | { kind: 'cast'; arg: Expr; type: ColType }
  | { kind: 'agg'; fn: AggFn; arg: Expr | null; distinct: boolean; type: ColType; pos?: number }

export type SelectItem =
  | { kind: 'star'; table?: string; pos: number }
  | { kind: 'expr'; expr: Expr; alias?: string }

export interface TableRef {
  table: string
  alias: string
  pos: number
}

export interface JoinClause {
  type: 'inner' | 'left'
  ref: TableRef
  on: Expr | null
}

export interface OrderItem {
  expr: Expr
  desc: boolean
}

export interface Select {
  distinct: boolean
  items: SelectItem[]
  from: TableRef
  joins: JoinClause[]
  where: Expr | null
  groupBy: Expr[]
  having: Expr | null
  orderBy: OrderItem[]
  limit: number | null
  offset: number
}

/** An error the person writing the query can act on. `pos` is an offset into the SQL text. */
export class SqlError extends Error {
  pos: number | null
  constructor(message: string, pos: number | null = null) {
    super(message)
    this.name = 'SqlError'
    this.pos = pos
  }
}
