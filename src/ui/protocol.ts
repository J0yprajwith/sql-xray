import type { Column } from '../engine/catalog.ts'
import type { Analysis, RuleId } from '../engine/index.ts'

export interface IndexKey {
  table: string
  column: string
}

export interface TableInfo {
  name: string
  columns: Column[]
  count: number
}

export type Request = { id: number } & (
  | {
      type: 'run'
      sql: string
      indexes: IndexKey[]
      disabled: RuleId[]
      /** Keep the effect of a statement that changes something. Otherwise it's only planned. */
      apply: boolean
    }
  | { type: 'csv'; name: string; text: string }
  | { type: 'reset' }
)

/** What the database looks like after a request. */
export interface State {
  tables: TableInfo[]
  indexes: IndexKey[]
}

export type Reply = { id: number } & (
  | ({
      ok: true
      analysis: Analysis | null
      /** What happened, for anything that isn't a query. */
      message: string | null
      /** The name of a table that was just loaded from a file. */
      loaded?: string
    } & State)
  | { ok: false; message: string; pos: number | null }
)
