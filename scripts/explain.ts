/**
 * Prints every stage of a query's optimization in the terminal.
 *
 *   npm run explain -- "SELECT city, COUNT(*) FROM customers GROUP BY city"
 */
import { EXAMPLES } from '../src/data/examples.ts'
import { tiffin } from '../src/data/tiffin.ts'
import { SqlError, analyze } from '../src/engine/index.ts'
import type { TracedStep } from '../src/engine/index.ts'
import { inputs } from '../src/engine/plan.ts'
import type { Plan } from '../src/engine/plan.ts'
import { count, detail, title } from '../src/ui/describe.ts'

const sql = process.argv[2] ?? EXAMPLES[0].sql

function print(step: TracedStep, p: Plan, indent = '  ') {
  const stats = step.stats.get(p.uid)
  const estimate = step.estimates.get(p.uid)
  const info = detail(p)
  console.log(`${indent}${title(p)}${info && `  [${info}]`}  rows ${count(stats?.rows ?? 0)} (expected ${count(estimate?.rows ?? 0)}), work ${count(stats?.work ?? 0)}`)
  for (const child of inputs(p)) print(step, child, `${indent}  `)
}

try {
  const { steps, rows, columns, advice, hints } = analyze(sql, tiffin())
  console.log(`${sql}\n`)
  for (const step of steps) {
    console.log(`${step.title}: ${step.stopped ? 'stopped after ' : ''}${count(step.work)} row operations`)
    for (const note of step.notes) console.log(`  - ${note}`)
    print(step, step.plan)
    console.log()
  }
  console.log(columns.map((c) => c.name).join(' | '))
  for (const row of rows.slice(0, 20)) console.log(row.map((v) => v ?? 'NULL').join(' | '))
  console.log(`(${rows.length} rows)`)
  for (const a of advice) console.log(`\nAn index on ${a.table}.${a.column} would bring this down to ${count(a.work)}.`)
  for (const h of hints) console.log(`\n${h}`)
} catch (error) {
  if (!(error instanceof SqlError)) throw error
  console.error(error.message)
  if (error.pos !== null) {
    const before = sql.slice(0, error.pos).split('\n')
    console.error(`\n${sql.split('\n')[before.length - 1]}\n${' '.repeat(before.at(-1)!.length)}^`)
  }
  process.exitCode = 1
}
