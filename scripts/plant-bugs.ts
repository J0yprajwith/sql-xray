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

const BUGS: Bug[] = [
  { name: 'WHERE moves into the optional side of a LEFT JOIN', file: optimizer, code: 'left) ? goLeft : above).push(l)', broken: 'left) ? goLeft : goRight).push(l)' },
  { name: 'ON conditions of a LEFT JOIN filter the side that must be kept', file: optimizer, code: '(within(tablesOf(l.expr), right) ? goRight : stay).push(l)', broken: '(within(tablesOf(l.expr), right) ? goRight : goLeft).push(l)' },
  { name: 'IS NULL is taken to reject NULLs', file: optimizer, code: 'return e.negated ? nullsPropagateFrom(e.arg) : new Set()', broken: 'return nullsPropagateFrom(e.arg)' },
  { name: 'NOT (x AND y) is taken to reject NULLs from either side', file: optimizer, code: "e.op === 'AND' || e.op === 'OR' ? intersect(l, r) : union(l, r)", broken: 'union(l, r)' },
  { name: 'NOT (a < b) becomes a > b', file: optimizer, code: "'<': '>='", broken: "'<': '>'" },
  { name: 'HAVING without GROUP BY moves below the grouping', file: optimizer, code: 'if (columns.size && within(columns, plain))', broken: 'if (within(columns, plain))' },
  { name: 'Index ranges include their open ends', file: optimizer, code: "open: cmp.op === '<' || cmp.op === '>'", broken: 'open: false' },
  { name: 'Index joins forget their extra conditions', file: optimizer, code: 'const residual = joinAnd(conditions.filter((c) => c !== k.expr))', broken: 'const residual = null' },
  { name: 'Join reordering loses conditions that touch one table', file: optimizer, code: 'return pred ? node({ op: \'filter\', input, pred }) : input\n  })\n  const wanted', broken: 'return input\n  })\n  const wanted' },
  { name: 'Tree searches skip duplicates left of a separator', file: btree, code: 'lowerBound(node.keys, range.lo)]', broken: 'upperBound(node.keys, range.lo)]' },
  { name: 'Leaf splits lose the link to the next leaf', file: btree, code: 'next: node.next }', broken: 'next: null }' },
  { name: 'Hash joins match NULL with NULL', file: executor, code: 'return key.includes(null) ? null : hashKey(key)', broken: 'return hashKey(key)' },
  { name: 'Heap ties come out in any order', file: executor, code: 'return a.at - b.at', broken: 'return 0' },
  { name: 'OFFSET is ignored when LIMIT is near', file: executor, code: 'best.slice(p.offset)', broken: 'best.slice(0, p.limit)' },
  { name: 'NOT IN ignores NULLs in the list', file: expr, code: 'return sawNull ? null : 1 - hit', broken: 'return 1 - hit' },
  { name: 'FALSE AND NULL is NULL when the NULL comes first', file: expr, code: 'return b === 0 ? 0 : a === null || b === null ? null : 1\n', broken: 'return a === null || b === null ? null : 1\n' },
]

const root = join(import.meta.dirname, '..')

function survives(bug: Bug): Promise<boolean> {
  const copy = mkdtempSync(join(tmpdir(), 'planted-'))
  for (const part of ['src', 'tests', 'package.json']) cpSync(join(root, part), join(copy, part), { recursive: true })
  const path = join(copy, bug.file)
  const source = readFileSync(path, 'utf8')
  if (source.split(bug.code).length !== 2) throw new Error(`"${bug.name}" no longer matches exactly one place in ${bug.file}`)
  writeFileSync(path, source.replace(bug.code, () => bug.broken))
  return new Promise((resolve) => {
    const tests = spawn(process.execPath, ['--no-warnings', '--test', 'tests/*.test.ts'], { cwd: copy, stdio: 'ignore' })
    tests.on('close', (code) => {
      rmSync(copy, { recursive: true, force: true })
      resolve(code === 0)
    })
  })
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
