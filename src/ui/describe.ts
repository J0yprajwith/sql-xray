import type { Estimate } from '../engine/estimate.ts'
import type { NodeStats } from '../engine/executor.ts'
import { show, splitAnd } from '../engine/expr.ts'
import type { Join, Plan, SortKey } from '../engine/plan.ts'

export const count = (n: number) => Math.round(n).toLocaleString('en-US')
export const rows = (n: number) => `${count(n)} row${Math.round(n) === 1 ? '' : 's'}`

const sortText = (keys: SortKey[]) => keys.map((k) => show(k.expr) + (k.desc ? ' DESC' : '')).join(', ')
const named = (p: { table: string; alias: string }) => (p.alias === p.table ? p.table : `${p.table} ${p.alias}`)
const JOIN_NAME: Record<Join['algo'], string> = { nested: 'nested loop', hash: 'hash join', index: 'index join' }
const capital = (s: string) => s[0].toUpperCase() + s.slice(1)

export function title(p: Plan): string {
  switch (p.op) {
    case 'scan': return `Read ${named(p)}`
    case 'indexScan': return `Index scan ${named(p)}`
    case 'lookup': return `Look up ${named(p)}`
    case 'join': return p.type === 'left' ? `Left ${JOIN_NAME[p.algo]}` : capital(JOIN_NAME[p.algo])
    case 'filter': return 'Filter'
    case 'aggregate': return p.keys.length ? 'Group' : 'Aggregate'
    case 'project': return 'Output columns'
    case 'distinct': return 'Remove duplicates'
    case 'sort': return 'Sort'
    case 'topN': return `Keep top ${p.limit + p.offset}`
    case 'limit': return `Stop after ${p.limit + p.offset}`
    case 'empty': return 'Nothing to read'
  }
}

/** The condition or columns an operator works with. */
export function detail(p: Plan): string {
  switch (p.op) {
    case 'scan': return p.filter ? show(p.filter) : 'every row'
    case 'indexScan': return [p.cond, ...splitAnd(p.filter)].map((e) => show(e)).join(' AND ')
    case 'lookup': return [`${p.alias}.${p.column} = ${show(p.key)}`, ...splitAnd(p.filter).map((e) => show(e))].join(' AND ')
    case 'join': return p.on ? show(p.on) : 'every pair'
    case 'filter': return show(p.pred)
    case 'aggregate': return [...p.keys.map((k) => show(k.expr)), ...p.aggs.map((a) => a.id.slice(5))].join(', ')
    case 'project': return p.items.map((i) => i.name).join(', ')
    case 'distinct': return 'on every column'
    case 'sort': case 'topN': return sortText(p.keys)
    case 'limit': return p.offset ? `skip ${p.offset}, then take ${p.limit}` : ''
    case 'empty': return 'no row can match'
  }
}

/** What the operator does, for someone meeting it for the first time. */
export function explain(p: Plan): string {
  switch (p.op) {
    case 'scan':
      return p.filter ? `Reads all of ${p.table} from start to end and keeps the rows that pass the filter.` : `Reads all of ${p.table} from start to end.`
    case 'indexScan':
      return `Walks down the B+ tree on ${p.table}.${p.column} to the first match, then follows the leaves until the condition stops being true. Other rows are never read.`
    case 'lookup':
      return `Runs once for every row coming in from the other side of the join. Each time, it walks the B+ tree on ${p.table}.${p.column} straight to the matching rows.`
    case 'join': {
      const left = p.type === 'left' ? ' Rows from the first input that match nothing are kept, with NULLs filled in.' : ''
      if (p.algo === 'nested') return `Compares every row of one input with every row of the other. The work is one size multiplied by the other, which is why it grows so quickly.${left}`
      if (p.algo === 'hash') return `Puts one input in a hash table, then looks up each row of the other. The work is the two sizes added together instead of multiplied.${left}`
      return `Takes each row of the first input and finds its partners through an index, so the second table is never read in full.${left}`
    }
    case 'filter': return 'Checks each row and drops the ones that fail.'
    case 'aggregate': return p.keys.length ? 'Collects rows into groups in a hash table, and updates the totals for a group as each row arrives.' : 'Runs through every row to work out one line of totals.'
    case 'project': return 'Works out the columns in your SELECT list. This is so cheap that it counts as no work.'
    case 'distinct': return 'Remembers every row it has let through and drops repeats.'
    case 'sort': return 'Has to see every row before it can hand on the first one. The work is the number of comparisons made.'
    case 'topN': return `Keeps the best ${p.limit + p.offset} rows seen so far in a heap. Most new rows lose to the worst one kept, which takes a single comparison.`
    case 'limit': return 'Stops asking for rows once it has enough, which stops everything below it too.'
    case 'empty': return 'The condition can never be true, so no table is read at all.'
  }
}

/** Points out an estimate that missed by a lot, because that's how real plans go wrong. */
export function surprise(estimate: Estimate | undefined, actual: NodeStats): string | null {
  if (!estimate) return null
  const [e, a] = [Math.max(1, estimate.rows), Math.max(1, actual.rows)]
  const factor = Math.max(e / a, a / e)
  if (factor < 5 || Math.abs(e - a) < 20) return null
  return `The estimate was ${Math.round(factor)} times too ${e > a ? 'high' : 'low'}. Statistics describe each column on its own, so they miss how values line up across columns and tables.`
}
