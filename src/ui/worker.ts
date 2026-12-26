/** Runs the engine off the main thread, so a slow plan never freezes the page. The tables live here too. */
import { CsvError, readCsv, sqlName } from '../data/csv.ts'
import { tiffin } from '../data/tiffin.ts'
import { SqlError, analyze, describeChange, isDefinition, run } from '../engine/index.ts'
import type { Catalog } from '../engine/index.ts'
import type { Reply, Request, State } from './protocol.ts'

let db: Catalog = tiffin()

const state = (): State => ({
  tables: [...db.tables.values()].map(({ name, columns, count }) => ({ name, columns, count })),
  indexes: db.indexes.map(({ table, column }) => ({ table, column })),
})

function answer(request: Request): Reply {
  const { id } = request
  if (request.type === 'reset') {
    db = tiffin()
    return { id, ok: true, analysis: null, message: null, ...state() }
  }
  if (request.type === 'csv') {
    const { columns, rows } = readCsv(request.text)
    const wanted = sqlName(request.name.replace(/\.[^.]*$/, ''), 'data')
    let name = wanted
    for (let n = 2; db.tables.has(name); n++) name = `${wanted}_${n}`
    db.addTable(name, columns, rows)
    return { id, ok: true, analysis: null, message: null, loaded: name, ...state() }
  }

  const { sql, indexes, disabled, apply } = request
  // Replacing the catalog keeps only the trees that are still wanted, so every tree that's left is kept up to date.
  db = db.withIndexes(indexes.filter((i) => db.tables.get(i.table)?.columns.some((c) => c.name === i.column)))
  if (isDefinition(sql)) {
    const message = apply ? run(sql, db) : null
    return { id, ok: true, analysis: null, message, ...state() }
  }
  const analysis = analyze(sql, db, { disabled: new Set(disabled), budget: 25_000_000 })
  let message: string | null = null
  if (analysis.change) {
    if (apply) db.commit(analysis.change)
    message = apply ? describeChange(analysis.change) : null
  }
  // The page only needs to know how many rows would change, not every one of them.
  return { id, ok: true, analysis: { ...analysis, change: analysis.change && { ...analysis.change, rows: [] } }, message, ...state() }
}

addEventListener('message', (event: MessageEvent<Request>) => {
  let reply: Reply
  try {
    reply = answer(event.data)
  } catch (error) {
    const known = error instanceof SqlError || error instanceof CsvError
    if (!known) console.error(error)
    const message = known ? error.message : `Something went wrong inside the engine: ${(error as Error).message}`
    reply = { id: event.data.id, ok: false, message, pos: error instanceof SqlError ? error.pos : null }
  }
  postMessage(reply)
})
