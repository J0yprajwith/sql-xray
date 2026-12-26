import type { Estimate } from '../engine/estimate.ts'
import type { NodeStats } from '../engine/executor.ts'
import { show, showOrder, splitAnd } from '../engine/expr.ts'
import { ROW } from '../engine/plan.ts'
import type { Join, Plan } from '../engine/plan.ts'

export const count = (n: number) => Math.round(n).toLocaleString('en-US')
export const rows = (n: number) => `${count(n)} row${Math.round(n) === 1 ? '' : 's'}`

const named = (p: { table: string; alias: string }) => (p.alias === p.table ? p.table : `${p.table} ${p.alias}`)
const JOIN_NAME: Record<Join['algo'], string> = { nested: 'nested loop', hash: 'hash join', index: 'index join' }
const JOIN_TYPE: Record<Join['type'], string> = { inner: '', left: 'left ', full: 'full ', semi: 'semi ', anti: 'anti ' }
const capital = (s: string) => s[0].toUpperCase() + s.slice(1)

export function title(p: Plan): string {
  switch (p.op) {
    case 'scan': return `Read ${named(p)}`
    case 'indexScan': return `Index scan ${named(p)}`
    case 'indexUnion': return `Index scans ${named(p)}`
    case 'values': return 'Listed values'
    case 'recursive': return `Repeat ${p.name}`
    case 'working': return `Last round of ${p.name}`
    case 'write': return `${{ insert: 'Add to', update: 'Change', delete: 'Delete from' }[p.type]} ${p.table}`
    case 'lookup': return `Look up ${named(p)}`
    case 'join': return capital(JOIN_TYPE[p.type] + JOIN_NAME[p.algo])
    case 'apply': return p.once ? 'Subquery, run once' : 'Subquery per row'
    case 'window': return 'Window'
    case 'append': return 'One after the other'
    case 'setOp': return p.type === 'intersect' ? 'Keep shared rows' : 'Remove matching rows'
    case 'single': return 'One empty row'
    case 'filter': return 'Filter'
    case 'aggregate': return p.keys.length ? 'Group' : 'Aggregate'
    case 'project': return p.as ? `Subquery ${p.as}` : 'Output columns'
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
    case 'indexScan': return [...splitAnd(p.cond), ...splitAnd(p.filter)].map((e) => show(e)).join(' AND ') || `in ${p.column} order`
    case 'indexUnion': return show(p.filter)
    case 'values': return `${p.rows.length} row${p.rows.length === 1 ? '' : 's'}`
    case 'recursive': return 'until nothing new turns up'
    case 'working': return 'newest rows only'
    case 'write': return p.type === 'delete' ? 'rows and index entries' : p.columns.join(', ')
    case 'lookup': return [`${p.alias}.${p.column} = ${show(p.key)}`, ...splitAnd(p.filter).map((e) => show(e))].join(' AND ')
    case 'join': return p.on ? show(p.on) : 'every pair'
    case 'apply': return p.mode === 'scalar' ? p.text : `${p.mode === 'in' ? `${show(p.arg!)} IN` : 'EXISTS'} ${p.text}`
    case 'window': return p.fns.map((f) => f.text).join(', ')
    case 'append': return 'every row of both'
    case 'setOp': return p.type === 'intersect' ? 'INTERSECT' : 'EXCEPT'
    case 'single': return ''
    case 'filter': return show(p.pred)
    case 'aggregate': return [...p.keys.map((k) => show(k.expr)), ...p.aggs.map((a) => a.text)].join(', ')
    case 'project': return p.items.map((i) => (i.name === ROW ? 'row number' : i.name)).join(', ')
    case 'distinct': return 'on every column'
    case 'sort': case 'topN': return showOrder(p.keys)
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
      if (p.points) return `Walks down the B+ tree on ${p.table}.${p.column} once for each value in the list. Other rows are never read.`
      if (!p.cond) return `Reads ${p.table} through the B+ tree on ${p.column}, from the ${p.reverse ? 'largest' : 'smallest'} value ${p.reverse ? 'down' : 'up'}, so the rows come out sorted.`
      return `Walks down the B+ tree on ${p.table}.${p.column} to the ${p.reverse ? 'last' : 'first'} match, then follows the leaves ${p.reverse ? 'backwards ' : ''}until the condition stops being true. Other rows are never read.`
    case 'indexUnion':
      return 'Looks up each part of the OR in its own index and puts the results together, leaving out rows it has already found.'
    case 'values': return 'Rows written out in the query itself.'
    case 'recursive':
      return `Runs the first input once, then the second input again and again. Each round only sees the rows the round before it found, and it ends when a round finds nothing${p.distinct ? ' new' : ''}.`
    case 'working': return `The rows of ${p.name} that the last round found.`
    case 'write':
      return `${{ insert: 'Adds each row', update: 'Writes the new values', delete: 'Removes each row' }[p.type]}, and keeps every index on ${p.table} in step. Each index entry that comes or goes costs a walk down its tree, which is why more indexes make changes slower.`
    case 'lookup':
      return `Runs once for every row coming in from the other side of the join. Each time, it walks the B+ tree on ${p.table}.${p.column} straight to the matching rows.`
    case 'join': {
      const left = {
        inner: '',
        left: ' Rows from the first input that match nothing are kept, with NULLs filled in.',
        full: ' Rows from either input that match nothing are kept, with NULLs filled in.',
        semi: ' It keeps each row of the first input that has a partner, and stops looking after finding one.',
        anti: ' It keeps only the rows of the first input that have no partner.',
      }[p.type]
      if (p.algo === 'nested') return `Compares every row of one input with every row of the other. The work is one size multiplied by the other, which is why it grows so quickly.${left}`
      if (p.algo === 'hash') return `Puts one input in a hash table, then looks up each row of the other. The work is the two sizes added together instead of multiplied.${left}`
      return `Takes each row of the first input and finds its partners through an index, so the second table is never read in full.${left}`
    }
    case 'apply':
      return p.once
        ? "Runs the subquery on the side a single time and remembers the answer, because it's the same for every row."
        : 'Runs the whole subquery on the side again for every row coming in. The work below it is multiplied by the number of rows.'
    case 'window': return 'Sorts the rows into partitions, then works out a value for each row by looking at the ones around it. Every row is kept.'
    case 'append': return 'Hands on every row of the first input, then every row of the second.'
    case 'setOp': return `Remembers every row of the second input, then goes through the first and keeps the ones that ${p.type === 'intersect' ? 'are' : "aren't"} there. Repeats are dropped.`
    case 'single': return 'A SELECT without FROM still needs one row to work from.'
    case 'filter': return 'Checks each row and drops the ones that fail.'
    case 'aggregate': return p.keys.length ? 'Collects rows into groups in a hash table, and updates the totals for a group as each row arrives.' : 'Runs through every row to work out one line of totals.'
    case 'project': return p.as ? `The edge of the subquery called ${p.as}. It only renames columns.` : 'Works out the columns in the SELECT list. This is so cheap that it counts as no work.'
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
