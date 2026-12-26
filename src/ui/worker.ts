/** Runs the engine off the main thread, so a slow plan never freezes the page. The tables live here too. */
import { BANK_QUESTIONS, bank } from '../data/bank.ts'
import { readCsv } from '../data/csv.ts'
import { OpenError, toCatalog } from '../data/database.ts'
import type { Database } from '../data/database.ts'
import { EXAMPLES } from '../data/examples.ts'
import type { Example } from '../data/examples.ts'
import { MAX_BYTES, openFiles } from '../data/open.ts'
import { findLinks, writeQuestions } from '../data/questions.ts'
import { tiffin } from '../data/tiffin.ts'
import { SqlError, analyze, describeChange, isDefinition, plainName, run } from '../engine/index.ts'
import type { Catalog } from '../engine/index.ts'
import type { DatabaseId, DatabaseInfo, Reply, Request, State } from './protocol.ts'

/** The last file that was opened, kept so it can be put back or returned to. */
let own: { file: Database; questions: Example[] } | null = null
let open: DatabaseId = 'tiffin'
let db: Catalog = tiffin()

const state = (): State => ({
  tables: [...db.tables.values()].map(({ name, columns, count }) => ({ name, columns, count })),
  indexes: db.indexes.map(({ table, column }) => ({ table, column })),
})

function start(id: DatabaseId): DatabaseInfo {
  open = id
  if (id === 'tiffin') {
    db = tiffin()
    return { id, title: 'Food delivery', labels: {}, notes: [], questions: EXAMPLES }
  }
  if (id === 'bank') {
    db = toCatalog(bank())
    return { id, title: 'Banking', labels: {}, notes: [], questions: BANK_QUESTIONS }
  }
  db = toCatalog(own!.file)
  return { id, title: own!.file.title, labels: own!.file.labels, notes: own!.file.notes, questions: own!.questions }
}

async function read(files: File[]) {
  const total = files.reduce((sum, f) => sum + f.size, 0)
  if (total > MAX_BYTES) throw new OpenError(`That's ${Math.round(total / 1024 / 1024).toLocaleString('en-US')} MB. The limit is ${MAX_BYTES / 1024 / 1024} MB, because the whole file has to fit in this browser tab.`)
  return Promise.all(files.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })))
}

async function answer(request: Request): Promise<Reply> {
  const { id } = request
  const done = { id, ok: true as const, analysis: null, message: null }
  if (request.type === 'reset') return { ...done, database: start(open), ...state() }
  if (request.type === 'switch') return { ...done, database: start(request.to), ...state() }
  if (request.type === 'open') {
    const file = await openFiles(await read(request.files))
    const catalog = toCatalog(file)
    own = { file, questions: writeQuestions(catalog, findLinks(catalog, file.links), file.labels) }
    return { ...done, database: start('own'), ...state() }
  }
  if (request.type === 'add') {
    let added = ''
    const tables = (await read(request.files)).map(({ name, bytes }) => ({ name, ...readCsv(new TextDecoder().decode(bytes)) }))
    for (const { name: file, columns, rows } of tables) {
      const wanted = plainName(file.replace(/\.[^.]*$/, ''), 'data')
      let name = wanted
      for (let n = 2; db.tables.has(name); n++) name = `${wanted}_${n}`
      db.addTable(name, columns, rows)
      added ||= name
    }
    return { ...done, added, ...state() }
  }

  const { sql, indexes, disabled, apply } = request
  // Replacing the catalog keeps only the trees that are still wanted, so every tree that's left is kept up to date.
  db = db.withIndexes(indexes.filter((i) => db.tables.get(i.table)?.columns.some((c) => c.name === i.column)))
  if (isDefinition(sql)) return { ...done, message: apply ? run(sql, db) : null, ...state() }
  // Big tables make every row operation slower, so give up on hopeless plans sooner.
  const rows = [...db.tables.values()].reduce((sum, t) => sum + t.count, 0)
  const analysis = analyze(sql, db, { disabled: new Set(disabled), budget: rows > 30_000 ? 8_000_000 : 25_000_000 })
  let message: string | null = null
  if (analysis.change) {
    if (apply) db.commit(analysis.change)
    message = apply ? describeChange(analysis.change) : null
  }
  // The page only needs to know how many rows would change, not every one of them.
  return { id, ok: true, analysis: { ...analysis, change: analysis.change && { ...analysis.change, rows: [] } }, message, ...state() }
}

// One request at a time, because reading a file takes a while and the next request may be about its tables.
let queue: Promise<void> = Promise.resolve()

addEventListener('message', (event: MessageEvent<Request>) => {
  queue = queue.then(async () => {
    let reply: Reply
    try {
      reply = await answer(event.data)
    } catch (error) {
      const known = error instanceof SqlError || error instanceof OpenError
      if (!known) console.error(error)
      const { id, type } = event.data
      const about = type === 'open' || type === 'add' ? type : 'query'
      const message = known ? error.message : about === 'query' ? `Something went wrong inside the engine: ${(error as Error).message}` : `This file could not be read: ${(error as Error).message}`
      reply = { id, ok: false, message, pos: error instanceof SqlError ? error.pos : null, about }
    }
    postMessage(reply)
  })
})
