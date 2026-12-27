import type { Link } from '../data/database.ts'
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
  /** Columns that point to a row of another table. */
  links: Link[]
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
      /** True when this text was run before and only a switch has changed since. The statements before the last one are done already. */
      again?: boolean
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
  /** Saved queries that work like tables. */
  views: { name: string; columns: string[] }[]
  indexes: IndexKey[]
}

export type Reply = { id: number } & (
  | ({
      ok: true
      analysis: Analysis | null
      /** What happened, for anything that isn't a query. */
      message: string | null
      /** For a script: what the statements before the last one did. */
      before?: string[]
      /** The name of a table that was just added from a file. */
      added?: string
      /** Set when a different database is now open, or this one has new questions. */
      database?: DatabaseInfo
    } & State)
  | {
      ok: false
      message: string
      pos: number | null
      /** What to write instead of the word at `pos`. */
      fix: string | null
      about: 'query' | 'open' | 'add'
      /** Set when a script stopped part of the way, after changing something. */
      state?: State
    }
)
