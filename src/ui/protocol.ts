import type { Analysis, RuleId } from '../engine/index.ts'

export interface IndexKey {
  table: string
  column: string
}

export interface Request {
  id: number
  sql: string
  indexes: IndexKey[]
  disabled: RuleId[]
}

export type Reply = { id: number; ok: true; analysis: Analysis } | { id: number; ok: false; message: string; pos: number | null }
