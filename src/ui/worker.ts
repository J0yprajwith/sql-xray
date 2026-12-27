/** Runs the engine off the main thread, so a slow plan never freezes the page. The tables live here too. */
import { BANK_QUESTIONS, bank } from '../data/bank.ts'
import { OpenError, lostViews, toCatalog } from '../data/database.ts'
import type { Database } from '../data/database.ts'
import { EXAMPLES } from '../data/examples.ts'
import type { Example } from '../data/examples.ts'
import { MAX_BYTES, openFiles } from '../data/open.ts'
import { findLinks, writeQuestions } from '../data/questions.ts'
import { LINKS, tiffin } from '../data/tiffin.ts'
import type { Column } from '../engine/catalog.ts'
import { SqlError, analyze, describeChange, isDefinition, run, splitStatements } from '../engine/index.ts'
import type { Catalog, Row } from '../engine/index.ts'
import type { DatabaseId, DatabaseInfo, Reply, Request, State } from './protocol.ts'

/** The last file that was opened, kept so it can be put back or returned to. */
let own: { file: Database; questions: Example[] } | null = null
let open: DatabaseId = 'tiffin'
let db: Catalog = tiffin()
/** Tables added from files. Undoing changes to the data keeps them. */
interface Added { name: string; columns: Column[]; rows: Row[] }
let added: Added[] = []
let addedNotes: string[] = []
/** The other databases, with whatever was done to them, for when the reader comes back. */
const left = new Map<DatabaseId, { db: Catalog; added: Added[]; addedNotes: string[] }>()

/** Rows of an answer that are sent to the page. */
const KEEP = 50_000
/** Milliseconds one plan can take */
const PATIENCE = 2500

const state = (): State => ({
  tables: [...db.tables.values()].map(({ name, columns, count }) => ({ name, columns: columns.map((c) => ({ name: c.name, type: c.type })), count })),
  views: [...db.views.values()].flatMap(({ name }) => {
    try {
      return [{ name, columns: analyze(`SELECT * FROM "${name}" LIMIT 0`, db, { advise: false }).columns.map((c) => c.name) }]
    } catch {
      return [] // a table behind it is gone
    }
  }),
  indexes: db.indexes.map(({ table, column }) => ({ table, column })),
})

/** Opens a database the way it was at first. */
function start(id: DatabaseId): DatabaseInfo {
  open = id
  if (id === 'tiffin') db = tiffin()
  else db = toCatalog(id === 'bank' ? bank() : own!.file)
  for (const { name, columns, rows } of added) db.addTable(name, columns, rows)
  return about()
}

/** Leaves the open database as it is, and goes to another. */
function goTo(id: DatabaseId): DatabaseInfo {
  left.set(open, { db, added, addedNotes })
  const before = left.get(id)
  ;({ added, addedNotes } = before ?? { added: [], addedNotes: [] })
  if (!before) return start(id)
  db = before.db
  open = id
  return about()
}

const BANK_LINKS = bank().links

/** The open database, for the page. */
function about(): DatabaseInfo {
  const info = open === 'tiffin' ? { id: open, title: 'Food delivery', labels: {}, notes: [], known: LINKS, questions: EXAMPLES }
    : open === 'bank' ? { id: open, title: 'Banking', labels: {}, notes: [], known: BANK_LINKS, questions: BANK_QUESTIONS }
    : { id: open, title: own!.file.title, labels: own!.file.labels, notes: own!.file.notes, known: own!.file.links, questions: own!.questions }
  const { id, title, labels, known } = info
  const links = open === 'own' || added.length ? findLinks(db, known) : known
  const more = !added.length ? [] : writeQuestions(db, links, labels, new Set(added.map((t) => t.name))).map((q): Example => ({ ...q, group: 'About the table you added' }))
  return { id, title, labels, links, notes: [...info.notes, ...addedNotes], questions: [...more, ...info.questions] }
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
  if (request.type === 'switch') return { ...done, database: goTo(request.to), ...state() }
  if (request.type === 'open') {
    const file = await openFiles(await read(request.files))
    const catalog = toCatalog(file)
    file.notes.push(...lostViews(file, catalog))
    left.set(open, { db, added, addedNotes })
    own = { file, questions: writeQuestions(catalog, findLinks(catalog, file.links), file.labels) }
    ;[added, addedNotes] = [[], []]
    open = 'own'
    db = catalog
    return { ...done, database: about(), ...state() }
  }
  if (request.type === 'add') {
    const file = await openFiles(await read(request.files))
    let first = ''
    for (const { name: wanted, columns, rows } of file.tables) {
      let name = wanted
      for (let n = 2; db.tables.has(name) || db.views.has(name); n++) name = `${wanted}_${n}`
      db.addTable(name, columns, rows)
      added.push({ name, columns, rows })
      first ||= name
    }
    addedNotes.push(...file.notes)
    return { ...done, added: first, database: about(), ...state() }
  }

  const { sql, indexes, disabled, apply, again } = request
  // Replacing the catalog keeps only the trees that are still wanted, so every tree that's left is kept up to date.
  db = db.withIndexes(indexes.filter((i) => db.tables.get(i.table)?.columns.some((c) => c.name === i.column)))
  const statements = splitStatements(sql)
  if (!statements.length) {
    if (sql.trim()) return { ...done, message: 'There is nothing here to run. Every change is kept right away, so BEGIN, COMMIT and USE have no effect.', ...state() }
    throw new SqlError('Write a query to get started.', 0)
  }
  if (statements.length > 1 && !apply && !again) return { ...done, message: `These are ${statements.length} statements. Press Run query to run them in order.`, ...state() }

  // Big tables make every row operation slower, so give up on hopeless plans sooner.
  const budget = [...db.tables.values()].reduce((sum, t) => sum + t.count, 0) > 30_000 ? 8_000_000 : 25_000_000
  const before: string[] = []
  const last = statements.at(-1)!
  let now = statements[0]
  try {
    if (apply) {
      for (now of statements.slice(0, -1)) {
        const said = run(now.sql, db, budget)
        if (!/^\s*(\(|select|with|values|explain)/i.test(now.sql)) before.push(said) // only the last answer is shown
      }
    }
    now = last
    if (isDefinition(now.sql)) return { ...done, message: apply ? run(now.sql, db, budget) : null, before, ...state() }
    const analysis = analyze(now.sql, db, { disabled: new Set(disabled), budget, keep: KEEP, patience: PATIENCE, hold: !again })
    let message: string | null = null
    if (analysis.change) {
      if (apply) db.commit(analysis.change)
      message = apply ? describeChange(analysis.change) : null
    }
    // The page only needs to know how many rows would change, not every one of them.
    return { id, ok: true, analysis: { ...analysis, change: analysis.change && { ...analysis.change, rows: [] } }, message, before, ...state() }
  } catch (error) {
    if (error instanceof RangeError) throw new SqlError('This query is nested too deeply to work through. Split it into smaller parts.')
    if (!(error instanceof SqlError)) throw error
    if (statements.length === 1) throw new SqlError(error.message, error.pos === null ? null : now.start + error.pos, error.fix)
    // Point at the right place in the whole script, and say what was already done.
    const place = `Statement ${statements.indexOf(now) + 1} of ${statements.length}`
    const why = before.length ? `${error.message.replace(/ Nothing was changed\.$/, '')} The statements before it were carried out.` : error.message
    throw new ScriptError(`${place}: ${why}`, error.pos === null ? now.start : now.start + error.pos, error.fix, before.length > 0)
  }
}

/** A mistake somewhere in a script of several statements. */
class ScriptError extends SqlError {
  changed: boolean
  constructor(message: string, pos: number, fix: string | null, changed: boolean) {
    super(message, pos, fix)
    this.changed = changed
  }
}

// One request at a time, because reading a file takes a while and the next request may be about its tables.
const waiting: Request[] = []
let working = false

async function work() {
  if (working) return
  working = true
  for (let request = waiting.shift(); request; request = waiting.shift()) {
    // A query that only looks is out of date once another one is waiting behind it.
    if (request.type === 'run' && !request.apply && waiting.some((r) => r.type === 'run')) continue
    postMessage(await reply(request))
    // Let messages that arrived in the meantime join the queue.
    await new Promise((resolve) => setTimeout(resolve))
  }
  working = false
}

async function reply(request: Request): Promise<Reply> {
  try {
    return await answer(request)
  } catch (error) {
    const known = error instanceof SqlError || error instanceof OpenError
    if (!known) console.error(error)
    const { id, type } = request
    const about = type === 'open' || type === 'add' ? type : 'query'
    const message = known ? error.message : about === 'query' ? `Something went wrong inside the engine: ${(error as Error).message}` : `This file could not be read: ${(error as Error).message}`
    return { id, ok: false, message, pos: error instanceof SqlError ? error.pos : null, fix: error instanceof SqlError ? error.fix : null, about, ...(error instanceof ScriptError && error.changed && { state: state() }) }
  }
}

addEventListener('message', (event: MessageEvent<Request>) => {
  waiting.push(event.data)
  void work()
})
