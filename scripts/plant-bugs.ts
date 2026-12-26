/**
 * Tests the tests. Each bug below is planted in a throwaway copy of the project, one at a time,
 * and the test suite has to notice. A bug that survives means there's a gap in the tests.
 *
 *   npm run plant-bugs
 */
import { spawn } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'

interface Bug {
  name: string
  file: string
  code: string
  broken: string
}

const optimizer = 'src/engine/optimizer.ts'
const executor = 'src/engine/executor.ts'
const expr = 'src/engine/expr.ts'
const btree = 'src/engine/btree.ts'
const flatten = 'src/engine/flatten.ts'
const windows = 'src/engine/window.ts'
const binder = 'src/engine/binder.ts'

const BUGS: Bug[] = [
  { name: 'WHERE moves into the optional side of a LEFT JOIN', file: optimizer, code: 'left) ? goLeft : above).push(l)', broken: 'left) ? goLeft : goRight).push(l)' },
  { name: 'ON conditions of a LEFT JOIN filter the side that must be kept', file: optimizer, code: "p.type === 'semi' && within(tables, left)", broken: 'within(tables, left)' },
  { name: 'IS NULL is taken to reject NULLs', file: optimizer, code: 'return e.negated ? nullsPropagateFrom(e.arg) : new Set()', broken: 'return nullsPropagateFrom(e.arg)' },
  { name: 'NOT (x AND y) is taken to reject NULLs from either side', file: optimizer, code: "e.op === 'AND' || e.op === 'OR' ? intersect(l, r) : union(l, r)", broken: 'union(l, r)' },
  { name: 'NOT (a < b) becomes a > b', file: optimizer, code: "'<': '>='", broken: "'<': '>'" },
  { name: 'HAVING without GROUP BY moves below the grouping', file: optimizer, code: 'if (columns.size && within(columns, known))', broken: 'if (within(columns, known))' },
  { name: 'Index ranges include their open ends', file: optimizer, code: "open: cmp.op === '<' || cmp.op === '>'", broken: 'open: false' },
  { name: 'Index joins forget their extra conditions', file: optimizer, code: 'const residual = joinAnd(conditions.filter((c) => c !== k.expr))', broken: 'const residual = null' },
  { name: 'Join reordering loses conditions that touch one table', file: optimizer, code: 'return pred ? node({ op: \'filter\', input, pred }) : input\n  })\n  const wanted', broken: 'return input\n  })\n  const wanted' },
  { name: 'Tree searches skip duplicates left of a separator', file: btree, code: 'lowerBound(node.keys, range.lo)]', broken: 'upperBound(node.keys, range.lo)]' },
  { name: 'Leaf splits lose the link to the next leaf', file: btree, code: 'next: node.next, prev: node }', broken: 'next: null, prev: node }' },
  { name: 'Leaf splits leave the next leaf pointing back at the wrong one', file: btree, code: 'if (node.next) node.next.prev = right', broken: '' },
  { name: 'Hash joins match NULL with NULL', file: executor, code: 'return key.includes(null) ? null : hashKey(key)', broken: 'return hashKey(key)' },
  { name: 'Heap ties come out in any order', file: executor, code: 'return a.at - b.at', broken: 'return 0' },
  { name: 'OFFSET is ignored when LIMIT is near', file: executor, code: 'best.slice(p.offset)', broken: 'best.slice(0, p.limit)' },
  { name: 'NOT IN ignores NULLs in the list', file: expr, code: 'return sawNull ? null : 1 - hit', broken: 'return 1 - hit' },
  { name: 'FALSE AND NULL is NULL when the NULL comes first', file: expr, code: 'return b === 0 ? 0 : a === null || b === null ? null : 1\n', broken: 'return a === null || b === null ? null : 1\n' },
  { name: 'NOT IN becomes an anti join even when NULLs are possible', file: flatten, code: 'if (!neverNull(target.arg!,', broken: 'if (false && !neverNull(target.arg!,' },
  { name: 'COUNT is NULL for outer rows with no group', file: flatten, code: 'substitute(expr, counts)', broken: 'expr' },
  { name: 'A subquery that uses the outer row runs only once', file: flatten, code: "q.op !== 'apply' || q.outer.length", broken: "q.op !== 'apply'" },
  { name: 'Constants cross the edge of an outer join', file: flatten, code: "if (optional && q.items.some((i) => i.expr.kind !== 'col')) return q", broken: '' },
  { name: 'Conditions are lifted out of the ON of a LEFT JOIN', file: flatten, code: 'return p.on && mentions(p.on) ? null : node({ ...p, left, right })', broken: 'return node({ ...p, left, right, on: split(p.on) })' },
  { name: 'Aggregates are joined on conditions other than equality', file: flatten, code: "if (c.kind !== 'bin' || c.op !== '=') return null", broken: "if (c.kind !== 'bin') return null" },
  { name: 'Filters move below a window function', file: optimizer, code: 'columnsOf(l.expr).size && within(columnsOf(l.expr), plain) ? below : above', broken: 'within(tablesOf(l.expr), aliasesOf(p.input)) ? below : above' },
  { name: 'A FULL JOIN keeps the wrong side', file: optimizer, code: 'if (r && !l) [left, right] = [right, left]', broken: 'if (l && !r) [left, right] = [right, left]' },
  { name: 'A sort is skipped even though NULLs are missing from the index', file: optimizer, code: 'if (!bounded && stats.nullFraction > 0) return null', broken: '' },
  { name: 'A sort is skipped even though later keys matter', file: optimizer, code: 'if (rest.length && (', broken: 'if (rest.length > 9 && (' },
  { name: 'Reading an index backwards ignores its upper end', file: btree, code: 'range.hi === undefined ? node.children.length - 1 : upperBound(node.keys, range.hi)', broken: 'node.children.length - 1' },
  { name: 'A FULL JOIN forgets right rows without a partner', file: executor, code: 'if (open && used) emitUnused(inner, used, width, emit)', broken: '' },
  { name: 'A semi join returns a row once per partner', file: executor, code: "return [open && p.type !== 'semi', open]", broken: 'return [open, open]' },
  { name: 'EXCEPT keeps repeats', file: executor, code: 'if (other.has(hash) !== wanted || seen.has(hash)) return true', broken: 'if (other.has(hash) !== wanted) return true' },
  { name: 'IN (SELECT …) forgets that a NULL makes "no" uncertain', file: executor, code: 'found.has(null) ? null : 0', broken: '0' },
  { name: 'Ties in a running total are added one at a time', file: windows, code: "frame.unit === 'range' ? peer[i] : i", broken: 'i' },
  { name: 'RANK counts tied rows', file: windows, code: "case 'RANK': return all((i) => first[i] + 1)", broken: "case 'RANK': return all((i) => i + 1)" },
  { name: 'Two subqueries with the same alias share their columns', file: binder, code: 'for (let n = 2; this.aliases.has(alias); n++) alias = `${wanted}_${n}`', broken: '' },
]

const root = join(import.meta.dirname, '..')

async function survives(bug: Bug): Promise<boolean> {
  const copy = mkdtempSync(join(tmpdir(), 'planted-'))
  for (const part of ['src', 'tests', 'package.json']) cpSync(join(root, part), join(copy, part), { recursive: true })
  const path = join(copy, bug.file)
  const source = readFileSync(path, 'utf8')
  if (source.split(bug.code).length !== 2) throw new Error(`"${bug.name}" no longer matches exactly one place in ${bug.file}`)
  writeFileSync(path, source.replace(bug.code, () => bug.broken))
  const passes = (tests: string[]) => new Promise<boolean>((resolve) => {
    spawn(process.execPath, ['--no-warnings', '--test', ...tests], { cwd: copy, stdio: 'ignore' }).on('close', (code) => resolve(code === 0))
  })
  try {
    // The quick tests go first, so most bugs are caught in a second or two.
    return (await passes(['tests/btree.test.ts', 'tests/engine.test.ts'])) && (await passes(['tests/sqlite.test.ts']))
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
}

const queue = [...BUGS]
const survivors: string[] = []
await Promise.all(
  Array.from({ length: Math.max(1, Math.floor(availableParallelism() / 2)) }, async () => {
    for (let bug = queue.shift(); bug; bug = queue.shift()) {
      const missed = await survives(bug)
      if (missed) survivors.push(bug.name)
      console.log(`${missed ? 'MISSED' : 'caught'}  ${bug.name}`)
    }
  }),
)
console.log(`\n${BUGS.length - survivors.length} of ${BUGS.length} planted bugs caught.`)
process.exitCode = survivors.length ? 1 : 0
