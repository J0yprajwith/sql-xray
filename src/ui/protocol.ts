import type { Example } from '../data/examples.ts'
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

/** The two samples, and the last file the reader opened. */
export type DatabaseId = 'tiffin' | 'bank' | 'own'

export interface DatabaseInfo {
  id: DatabaseId
  title: string
  /** Names as the file writes them. The engine's own are in lower case. */
  labels: Record<string, string>
  /** What was left out or changed while the file was read. */
  notes: string[]
  questions: Example[]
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
  /** Open a file in place of the current database. */
  | { type: 'open'; files: File[] }
  /** Add files to the current database as tables. */
  | { type: 'add'; files: File[] }
  | { type: 'switch'; to: DatabaseId }
  /** Put the current database back the way it was when it was opened. */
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
      /** The name of a table that was just added from a file. */
      added?: string
      /** Set when a different database is now open. */
      database?: DatabaseInfo
    } & State)
  | { ok: false; message: string; pos: number | null; about: 'query' | 'open' | 'add' }
)
