import { useEffect, useRef, useState } from 'react'
import { EXAMPLES } from '../data/examples.ts'
import { RULES, written } from '../engine/index.ts'
import type { Analysis, RuleId, TracedStep } from '../engine/index.ts'
import { Answer, CopyButton } from './Answer.tsx'
import { Editor } from './Editor.tsx'
import { Film, Prose } from './Film.tsx'
import { count, rows } from './describe.ts'
import { addToHistory, linkTo, readHistory, readLink, rememberInAddress } from './link.ts'
import type { Link } from '../data/database.ts'
import type { DatabaseId, IndexKey } from './protocol.ts'
import { useEngine } from './useEngine.ts'

const same = (a: IndexKey, b: IndexKey) => a.table === b.table && a.column === b.column
const OWN = -1
/** The reader's own latest queries come after that in the list: -2, -3 and so on. */
const recent = (i: number) => OWN - 1 - i
/** With more tables than this, the page lists the first few and offers the rest. */
const MANY = 12

/** Whether one query can pass for an edited version of another, because they read a table in common. */
function related(a: string, b: string, tables: { name: string }[]) {
  const words = (sql: string) => new Set(sql.toLowerCase().match(/[\p{L}\d_]+/gu))
  const [x, y] = [words(a), words(b)]
  return tables.some((t) => x.has(t.name) && y.has(t.name))
}

/** Something the reader switched on or off, and how much work the plan took before that. */
interface Tweak {
  kind: 'index' | 'rule'
  what: string
  before: number | null
}

export function App() {
  /** What the address asks for: a query on one of the samples. */
  const [link] = useState(readLink)
  const first = link.sql ?? EXAMPLES[0].sql
  /** Position in the list of questions. It stays the same while the reader edits the query. */
  const [example, setExample] = useState(() => (link.database === 'tiffin' ? EXAMPLES.findIndex((e) => e.sql === first) : OWN))
  const [sql, setSql] = useState(first)
  /** The last statement that was run, whether the Run button did it, and how many times something has been run. */
  const [ran, setRan] = useState({ sql: first, own: false, n: 0 })
  const [history, setHistory] = useState(() => readHistory(link.database))
  const wanted = useRef(link.database === 'bank' ? link.sql : null)
  /** The last thing the reader typed that isn't one of the questions. */
  const draft = useRef('')
  const [disabled, setDisabled] = useState<RuleId[]>([])
  const [stage, setStage] = useState<TracedStep['id']>('written')
  const [tweak, setTweak] = useState<Tweak | null>(null)
  const top = useRef<HTMLElement>(null)
  const answer = useRef<HTMLDivElement>(null)
  const verdict = useRef<HTMLDivElement>(null)
  const [allTables, setAllTables] = useState(false)
  const { result, state, setState, database, error, fileError, busy, send } = useEngine({
    onAdded: (table) => openTable(table),
    onOpened: ({ id, questions }, fresh) => {
      setAllTables(false)
      setDisabled([])
      setHistory(readHistory(id))
      const sql = wanted.current ?? questions[0]?.sql ?? `SELECT *\nFROM ${written(fresh.tables[0].name)}\nLIMIT 20`
      wanted.current = null
      setExample(questions.findIndex((q) => q.sql === sql))
      runQuery(sql, false, fresh.indexes, [], id)
    },
  })
  const { questions, labels, links } = database
  const label = (name: string) => labels[name] ?? name
  const inSql = (name: string) => (written(name) === name ? label(name) : written(name))
  const [opened, setOpened] = useState<string | null>(null)
  if (database.id === 'own' && opened !== database.title) setOpened(database.title)
  const { tables, views, indexes } = state
  const analysis = result?.analysis ?? null

  /** Only the Run button applies changes. Picking an example or trying an index just shows the plan. */
  const runQuery = (text: string, apply: boolean, using = indexes, off = disabled, on = database.id) => {
    setSql(text)
    if (apply && chosen && !related(text, chosen.sql, tables)) setExample(OWN)
    setStage('written')
    setTweak(null)
    setRan(({ n }) => ({ sql: text, own: apply, n: n + 1 }))
    rememberInAddress(on, on === 'tiffin' && text === EXAMPLES[0].sql ? null : text)
    send({ type: 'run', sql: text, indexes: using, disabled: off, apply })
  }
  /** Nothing the reader typed gets lost when another query takes its place. */
  const keepDraft = () => {
    if (!sql.trim() || questions.some((q) => q.sql === sql) || history.includes(sql)) return
    draft.current = sql
    if (chosen || sql === ran.sql) setHistory(addToHistory(database.id, history, sql))
  }
  const pick = (i: number) => {
    keepDraft()
    setExample(Math.max(i, OWN))
    if (i < OWN) runQuery(history[recent(i)], false)
    else if (i === OWN) setSql(draft.current)
    else runQuery(questions[i].sql, false)
  }
  const openTable = (table: string) => {
    keepDraft()
    setExample(OWN)
    runQuery(`SELECT *\nFROM ${inSql(table)}\nLIMIT 20`, false)
    show(answer.current)
  }
  /** Runs the same query again and goes to the step where the change shows. If there's no such step, that's the final plan. */
  const again = (kind: Tweak['kind'], what: string, change: { indexes?: IndexKey[]; disabled?: RuleId[] }) => {
    const now = analysis?.steps.at(-1)
    setTweak({ kind, what, before: now && !now.stopped ? now.work : null })
    setStage(kind === 'index' ? 'index' : 'prune')
    send({ type: 'run', sql: ran.sql, indexes, disabled, apply: false, again: ran.own, ...change })
  }
  useEffect(() => {
    if (link.database === 'bank') send({ type: 'switch', to: 'bank' })
    else send({ type: 'run', sql: first, indexes: state.indexes, disabled: [], apply: false })
    // A link pasted over this one's address should open too.
    const reload = () => location.reload()
    addEventListener('hashchange', reload)
    return () => removeEventListener('hashchange', reload)
  }, [send])
  // Keep a query of the reader's own once it has worked, and on a phone, go down to its answer.
  useEffect(() => {
    if (result && ran.own && answer.current && answer.current.getBoundingClientRect().top > innerHeight * 0.75) show(answer.current)
    if (result && ran.own && !questions.some((q) => q.sql === ran.sql)) setHistory((list) => addToHistory(database.id, list, ran.sql))
  }, [result])

  const toggleIndex = (key: IndexKey) => {
    const had = indexes.some((i) => same(i, key))
    const next = had ? indexes.filter((i) => !same(i, key)) : [...indexes, key]
    setState({ tables, views, indexes: next })
    again('index', `${had ? 'Without' : 'With'} an index on \`${key.table}.${key.column}\``, { indexes: next })
  }
  const toggleRule = (id: RuleId) => {
    const off = disabled.includes(id)
    const next = off ? disabled.filter((r) => r !== id) : [...disabled, id]
    setDisabled(next)
    again('rule', `With "${RULES.find((r) => r.id === id)!.title}" switched ${off ? 'on' : 'off'}`, { disabled: next })
  }
  const allOn = () => {
    setDisabled([])
    again('rule', 'With every optimization switched on', { disabled: [] })
  }
  const openFiles = (files: File[]) => {
    if (!files.length) return
    show(top.current)
    send({ type: 'open', files })
  }
  const dragging = useDrop(openFiles)
  const notes = database.notes.length > 0 && <ul>{database.notes.map((n) => <li key={n}><Prose text={n} /></li>)}</ul>

  const steps = analysis?.steps ?? []
  const found = steps.findIndex((s) => s.id === stage)
  const at = found >= 0 ? found : steps.length - 1
  const chosen = questions[example] // undefined for a query of their own
  const next = chosen && questions[example + 1]
  const total = tables.reduce((sum, t) => sum + t.count, 0)
  const listed = allTables ? tables : tables.slice(0, MANY)

  /** Read out by screen readers when the answer changes. */
  const spoken = busy === 'open' || busy === 'add' ? 'Reading the file' : busy || error ? '' : analysis ? (analysis.kind === 'query' ? `Answer: ${rows(analysis.total)}` : result?.message ?? 'This query changes the data') : result?.message ?? ''

  /** What the last switch did, repeated next to the switches because the headline may be off the screen. */
  const effect = (kind: Tweak['kind']) => tweak?.kind === kind && !busy && analysis && (
    <div className="tweak">
      <Effect tweak={tweak} analysis={analysis} />
      <button className="link" onClick={() => show(verdict.current)}>See the plan</button>
    </div>
  )

  return (
    <>
      <header>
        <h1><Mark />SQL X-Ray</h1>
        <nav aria-label="Site">
          <a href="https://github.com/J0yprajwith/sql-xray" target="_blank" rel="noopener"><span>Code on&nbsp;</span>GitHub</a>
          <ThemeSwitch />
        </nav>
      </header>
      <main aria-busy={!!busy} inert={busy === 'open' || busy === 'add'}>
        <p className="unseen" role="status">{spoken}</p>
        <div className="band first">
          <p className="claim hero"><b>Ask a question in SQL.</b> See the answer, and how the database found it.</p>
          <section className="source" aria-label="Database and question" ref={top}>
            <label className="examples">
              <span>Database</span>
              <select id="database" value={database.id} onChange={(e) => {
                keepDraft()
                draft.current = ''
                send({ type: 'switch', to: e.target.value as DatabaseId })
              }}>
                <option value="tiffin">Food delivery (sample)</option>
                <option value="bank">Banking (sample)</option>
                {opened && <option value="own">{opened}</option>}
              </select>
            </label>
            <FilePicker id="open" accept=".db,.db3,.sqlite,.sqlite3,.s3db,.sql,.dump,.csv,.tsv,.txt,.xlsx,.xlsm,.json,.jsonl,.ndjson,.zip,.gz" onPick={openFiles}>
              {busy === 'open' ? 'Opening…' : 'Open your own'}
            </FilePicker>
            <label className="examples question">
              <span>Pick a question</span>
              <select id="example" value={example} onChange={(e) => pick(Number(e.target.value))}>
                {[...new Set(questions.map((e) => e.group))].map((group) => (
                  <optgroup key={group} label={group}>
                    {questions.map((e, i) => e.group === group && <option key={e.title} value={i}>{e.title}</option>)}
                  </optgroup>
                ))}
                <option value={OWN}>Write my own query</option>
                {history.length > 0 && (
                  <optgroup label="Your latest queries">
                    {history.map((q, i) => <option key={q} value={recent(i)}>{q.replace(/\s+/g, ' ').slice(0, 70)}</option>)}
                  </optgroup>
                )}
              </select>
            </label>
          </section>
          {fileError?.about === 'open' && <p className="error" role="alert"><Prose text={fileError.message} /></p>}
          {database.id === 'own' && (
            <div className="loaded">
              <p>
                {count(tables.length)} table{tables.length === 1 ? '' : 's'}, {rows(total)}. The file stays in this browser tab.
                {questions.length > 0 && ' The questions were written from its tables automatically, so check that they make sense for your data.'}
              </p>
              {notes}
            </div>
          )}
          {database.id !== 'own' && notes && <div className="loaded">{notes}</div>}
          <div className="split desk">
            <section className="ask" aria-label="Your query">
            <p className="about">
              {chosen ? <>{sql !== chosen.sql && <b>You've changed this one. It started as: </b>}{chosen.about}</> : 'Start with SELECT and the columns you want, then FROM and a table. The tables and their columns are listed below.'}
            </p>
            <Editor
              sql={sql}
              onChange={setSql}
              onRun={() => runQuery(sql, true)}
              onUndo={chosen && sql !== chosen.sql ? () => runQuery(chosen.sql, false) : undefined}
              error={error}
              onFix={(text) => runQuery(text, false)}
              busy={busy === 'run'}
            >
              {database.id !== 'own' && sql.trim() && <CopyButton text={() => linkTo(database.id, sql)!} done="Link copied">Copy a link to this query</CopyButton>}
            </Editor>
            {!chosen && (
              <dl className="crib">
                {tables.slice(0, MANY).map((t) => <div key={t.name}><dt>{inSql(t.name)}</dt><dd>{t.columns.map((c, i) => <span key={c.name}>{i > 0 && ', '}{inSql(c.name)} <small>{c.type.toLowerCase()}</small></span>)}</dd></div>)}
                {links.length > 0 && <div><dt>To join</dt><dd>{links.slice(0, MANY).map((l) => `${inSql(l.table)}.${inSql(l.column)} = ${inSql(l.toTable)}.${inSql(l.toColumn)}`).join(', ')}</dd></div>}
                {tables.length > MANY && <div><dt /><dd>and {count(tables.length - MANY)} more, listed under Tables</dd></div>}
              </dl>
            )}
            {chosen?.tryThis && <p className="try"><b>Try this.</b> {chosen.tryThis}</p>}
            <Syntax />
          </section>
          <section className="answer" aria-label="Answer" ref={answer}>
            {analysis ? (
              <>
                {error && <p className="outcome">Your last change has a mistake in it, so this is still the answer to the query before it.</p>}
                {result!.before && <Before did={result!.before} />}
                <Answer key={ran.n} analysis={analysis} done={result!.message ?? (ran.own ? 'This change has been made already. The plan below is for making it once more.' : null)} label={label} />
              </>
            ) : (
              <>
                {!error && result?.before && <Before did={result.before} />}
                <p className="outcome">
                  {error ? 'Fix the query to see its answer.' : result?.message ?? (result ? "This changes tables or indexes, so it has no plan. Press Run query to do it." : 'Working it out…')}
                </p>
              </>
            )}
          </section>
          </div>
        </div>

        {!analysis && !result && !error && <div className="film waiting" />}
        {analysis && (
          <>
            <div className="band split work" ref={verdict}>
              <div className="verdict">
                <Verdict analysis={analysis} tweak={busy ? null : tweak} />
                {disabled.length > 0 && (
                  <p className="tweak">
                    {disabled.length === 1 ? '1 optimization is' : `${disabled.length} optimizations are`} switched off.{' '}
                    <button className="link" onClick={allOn}>Switch {disabled.length === 1 ? 'it' : 'them'} back on</button>
                  </p>
                )}
              </div>
              {steps.length > 1 && <Stages steps={steps} at={at} onPick={(i) => setStage(steps[i].id)} />}
            </div>
            <Film key={ran.n} step={steps[at]} before={steps[at - 1]} place={steps.length > 1 ? `Step ${at + 1} of ${steps.length}` : 'The plan'}>
              {steps.length > 1 && (
                <nav aria-label="Step through">
                  <ol>
                    {steps.map((s, i) => <li key={s.id}><button aria-current={i === at ? 'step' : undefined} onClick={() => setStage(s.id)}>{s.title}</button></li>)}
                  </ol>
                  <button disabled={at === 0} onClick={() => setStage(steps[at - 1].id)}>Back</button>
                  <button disabled={at === steps.length - 1} onClick={() => setStage(steps[at + 1].id)}>
                    {at === steps.length - 1 ? 'Fully optimized' : <>Next<span>: {steps[at + 1].title.toLowerCase()}</span></>}
                  </button>
                </nav>
              )}
            </Film>
            <Advice
              analysis={analysis}
              onAdd={(key) => {
                toggleIndex(key)
                show(verdict.current)
              }}
            />
            {next && (
              <button
                className="onward"
                onClick={() => {
                  pick(example + 1)
                  show(top.current)
                }}
              >
                <span className="claim"><span>Next question.</span> <b>{next.title}</b></span>
                <span className="go">Open it</span>
              </button>
            )}
          </>
        )}

        <section className="band split shelf">
          <div className="lead">
            <div className="claim"><h2>Tables.</h2> <p>Tap a column to add or remove its index.</p></div>
            <p>
              An index is a sorted copy of one column, so the database can jump to a value instead of reading every row.
              Columns that have one are marked <Tick />
            </p>
            {effect('index')}
            <div className="actions">
              <FilePicker id="add" accept=".csv,.tsv,.txt,.xlsx,.xlsm,.json,.jsonl,.ndjson,.zip,.gz,text/csv" onPick={(files) => files.length && send({ type: 'add', files })}>
                {busy === 'add' ? 'Adding…' : 'Add a file as a table'}
              </FilePicker>
              <button className="plain" onClick={() => send({ type: 'reset' })}>Undo every change to the data</button>
            </div>
            {fileError?.about === 'add' && <p className="error" role="alert"><Prose text={fileError.message} /></p>}
            <details>
              <summary>How do I open my own database?</summary>
              <p>Press Open your own at the top, or drop the file anywhere on this page. It's read in your browser and isn't sent anywhere.</p>
              <dl>
                <dt>SQLite</dt><dd>Open the .db or .sqlite file itself.</dd>
                <dt>PostgreSQL</dt><dd><code>pg_dump -f mydb.sql mydb</code></dd>
                <dt>MySQL, MariaDB</dt><dd><code>mysqldump --result-file=mydb.sql mydb</code></dd>
                <dt>SQL Server</dt><dd>In Management Studio: Tasks, Generate Scripts, then Schema and data.</dd>
                <dt>Excel, CSV, JSON</dt><dd>Open the file. Each sheet becomes a table. You can pick several CSV files at once, or a zip of them.</dd>
              </dl>
              <p>It keeps up to 50,000 rows of each table. A web page can't connect to a running database server, so it needs a file.</p>
            </details>
          </div>
          <div className="rows">
            {listed.map(({ name: table, columns, count: n }) => (
              <div className="table" key={table}>
                <h3>{label(table)} <small>{rows(n)}</small></h3>
                <div className="chips">
                  {columns.map(({ name, type }) => {
                    const key = { table, column: name }
                    const on = indexes.some((i) => same(i, key))
                    return (
                      <button key={name} aria-pressed={on} aria-label={`Index on ${table}.${name}`} onClick={() => toggleIndex(key)}>
                        {on && <Tick />}{label(name)} <small>{type.toLowerCase()}</small>
                      </button>
                    )
                  })}
                </div>
                <button className="link" aria-label={`See rows of ${table}`} onClick={() => openTable(table)}>See rows</button>
                <Links of={table} links={links} label={label} />
              </div>
            ))}
            {views.map((v) => (
              <div className="table view" key={v.name}>
                <h3>{label(v.name)} <small>view</small></h3>
                <p className="soft">A saved query you can use like a table. Its columns: {v.columns.map(inSql).join(', ')}</p>
                <button className="link" aria-label={`See rows of ${v.name}`} onClick={() => openTable(v.name)}>See rows</button>
              </div>
            ))}
            {listed.length < tables.length && <div><button className="link" onClick={() => setAllTables(true)}>Show all {count(tables.length)} tables</button></div>}
          </div>
        </section>
        <section className="band split rules">
          <div className="lead">
            <div className="claim"><h2>Switch off an optimization.</h2> <p>These are the tricks the optimizer knows. Tap one to see what it was worth.</p></div>
            {effect('rule')}
          </div>
          <div className="chips">
            {RULES.map((r) => {
              const on = !disabled.includes(r.id)
              return <button key={r.id} aria-pressed={on} onClick={() => toggleRule(r.id)}>{on && <Tick />}{r.title}</button>
            })}
          </div>
        </section>
      </main>
      <footer>
        <p className="local">Everything runs in this page. Nothing is sent anywhere.</p>
        <p>The parser, B+ tree, optimizer and executor are written from scratch.</p>
        <p>The food delivery company and the bank in the samples are made up.</p>
      </footer>
      {dragging && <div className="drop"><p>Drop it to open it</p></div>}
    </>
  )
}

/** Dark unless the reader has picked light. The choice is remembered where the browser allows it. */
function ThemeSwitch() {
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme ?? 'dark')
  const other = theme === 'dark' ? 'light' : 'dark'
  return (
    <button
      onClick={() => {
        document.documentElement.dataset.theme = other
        setTheme(other)
        try {
          localStorage.setItem('theme', other)
        } catch {
          // Private windows can refuse. The page still changes, it just won't remember.
        }
      }}
    >
      {other === 'light' ? 'Light' : 'Dark'} mode
    </button>
  )
}

/** The columns of a table that point to other tables. */
function Links({ of, links, label }: { of: string; links: Link[]; label: (name: string) => string }) {
  const own = links.filter((l) => l.table === of)
  if (!own.length) return null
  return <p className="soft links">{own.map((l) => `${label(l.column)} points to ${label(l.toTable)}`).join(', ')}</p>
}

/** A short answer to "what can I write here?" */
function Syntax() {
  return (
    <details>
      <summary>What SQL works here?</summary>
      <dl>
        <dt>Asking</dt><dd>SELECT, JOIN of every kind, WHERE, GROUP BY with ROLLUP, HAVING, ORDER BY, LIMIT, subqueries, WITH and WITH RECURSIVE, UNION, INTERSECT, EXCEPT, and window functions such as RANK() OVER (…).</dd>
        <dt>Changing</dt><dd>INSERT, UPDATE, DELETE, CREATE TABLE with keys and defaults, ALTER TABLE, CREATE VIEW, CREATE INDEX and DROP. Several statements can go together with a ; after each.</dd>
        <dt>Functions</dt><dd>Text, numbers, dates and totals, by the names SQLite, PostgreSQL, MySQL and SQL Server use: SUBSTR and SUBSTRING, IFNULL and COALESCE, DATE_TRUNC, DATE_FORMAT, DATEDIFF, EXTRACT, STDDEV, MEDIAN and many more.</dd>
        <dt>Not here</dt><dd>Stored procedures, triggers, variables, arrays, and random numbers, because each plan would get different ones.</dd>
      </dl>
    </details>
  )
}

/** What the earlier statements of a script did. */
function Before({ did }: { did: string[] }) {
  if (!did.length) return null
  return (
    <ul className="notes" aria-label="What the statements before the last one did">
      {did.slice(0, 6).map((d, i) => <li key={i}>{d}</li>)}
      {did.length > 6 && <li>and {did.length - 6} more like these</li>}
    </ul>
  )
}

const Mark = () => (
  <svg className="mark" viewBox="0 0 32 32" aria-hidden="true">
    <path d="M0 0h24l8 8v24H0z" />
    <g><rect x="6" y="5" width="11" height="6" rx="2" /><rect x="6" y="13" width="11" height="6" rx="2" /><rect x="6" y="21" width="11" height="6" rx="2" /><path d="M17 15h5q4 0 4 4v3h-3v-3q0-1-1-1h-5z" /></g>
  </svg>
)

/** Brings a part of the page into view, for when a tap changes something further up. */
function show(part: HTMLElement | null) {
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches
  part?.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' })
}

const Tick = () => <svg className="tick" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6.5 4.8 9.2 10 3.2" /></svg>

/** A button that picks files. They're read in the browser and go no further. */
function FilePicker({ id, accept, onPick, children }: { id: string; accept: string; onPick: (files: File[]) => void; children: React.ReactNode }) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <input
        ref={input}
        id={id}
        type="file"
        // Phones grey out kinds of files they don't know, such as .db. What's inside decides anyway.
        accept={matchMedia('(pointer: coarse)').matches ? undefined : accept}
        multiple
        hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])]
          e.target.value = '' // so the same file can be picked again
          onPick(files)
        }}
      />
      <button className="plain" onClick={() => input.current?.click()}>{children}</button>
    </>
  )
}

/** Lets files be dropped anywhere on the page. True while one is being dragged over it. */
function useDrop(onDrop: (files: File[]) => void) {
  const [over, setOver] = useState(false)
  const handler = useRef(onDrop)
  handler.current = onDrop
  useEffect(() => {
    const files = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files')
    const drag = (e: DragEvent) => {
      if (!files(e)) return
      e.preventDefault()
      setOver(true)
    }
    const leave = (e: DragEvent) => !e.relatedTarget && setOver(false)
    const drop = (e: DragEvent) => {
      if (!files(e)) return
      e.preventDefault()
      setOver(false)
      handler.current([...e.dataTransfer!.files])
    }
    addEventListener('dragover', drag)
    addEventListener('dragleave', leave)
    addEventListener('drop', drop)
    return () => {
      removeEventListener('dragover', drag)
      removeEventListener('dragleave', leave)
      removeEventListener('drop', drop)
    }
  }, [])
  return over
}

function Verdict({ analysis, tweak }: { analysis: Analysis; tweak: Tweak | null }) {
  const { steps, kind } = analysis
  const [first, last] = [steps[0], steps[steps.length - 1]]
  const times = first.work / Math.max(1, last.work)
  const same = kind === 'query' ? 'Same answer' : 'Same change'
  const headline = () => {
    if (last.stopped) return 'Still too slow, even optimized'
    if (last.work === 0) return 'Answered without reading a single row'
    if (first.stopped) return `${same}, at least ${count(times)} times less work`
    if (times >= 10) return `${same}, ${count(times)} times less work`
    if (times >= 1.15) return `${same}, ${times.toFixed(1)} times less work`
    return 'The optimizer had little to do here'
  }
  const cost = () => {
    const [before, after] = [<b>{count(first.work)}</b>, <b>{count(last.work)}</b>]
    if (last.stopped) return <>It was stopped after {after} row operations, even optimized. Add a filter, a join condition or an index.</>
    if (first.stopped) return <>As written, it was stopped after {before} row operations. Optimized, it takes {after}.</>
    if (first.work === last.work) return <>It takes {after} row operations, both as written and optimized.</>
    return <>As written, it takes {before} row operations. Optimized, it takes {after}.</>
  }
  return (
    <>
      <div className="claim">
        <h2>{headline()}.</h2> <p>{cost()}</p>
      </div>
      {tweak && <div className="tweak" role="status"><Effect tweak={tweak} analysis={analysis} /></div>}
      <p className="meaning">A row operation is one small piece of work, such as reading a row or comparing two of them.</p>
    </>
  )
}

function Effect({ tweak: { what, before }, analysis }: { tweak: Tweak; analysis: Analysis }) {
  const last = analysis.steps[analysis.steps.length - 1]
  return (
    <p>
      <Prose text={what} />
      {last.stopped ? ', this query is stopped before it can finish.'
        : before === null ? <>, the work is now <b>{count(last.work)}</b>.</>
        : before === last.work ? ', nothing changes for this query.'
        : <>, the work goes from <b>{count(before)}</b> to <b>{count(last.work)}</b>.</>}
    </p>
  )
}

/** Work after each step, as bars. The scale is logarithmic, because anything else would hide all but the first. */
function Stages({ steps, at, onPick }: { steps: TracedStep[]; at: number; onPick: (i: number) => void }) {
  const list = useRef<HTMLDivElement>(null)
  const logs = steps.map((s) => Math.log10(Math.max(1, s.work)))
  // A log scale has no zero, so start one power of ten below the smallest bar.
  const floor = Math.max(0, Math.floor(Math.min(...logs)) - 1)
  const height = (i: number) => Math.max(0.03, (logs[i] - floor) / Math.max(1, Math.max(...logs) - floor))
  return (
    <figure>
      <figcaption>
        Each bar is the work left after one more improvement. Tap one to see its plan. The heights use a log scale, which keeps the small
        ones visible.
      </figcaption>
      <div
        className="stages"
        role="tablist"
        aria-label="Optimization steps"
        ref={list}
        onKeyDown={(e) => {
          const move = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
          const next = Math.min(steps.length - 1, Math.max(0, at + move))
          if (!move || next === at) return
          e.preventDefault()
          onPick(next)
          ;(list.current?.children[next] as HTMLElement).focus()
        }}
      >
        {steps.map((s, i) => (
          <button key={s.id} role="tab" aria-controls="plan" aria-selected={i === at} tabIndex={i === at ? 0 : -1} aria-label={`${s.title}: ${count(s.work)} row operations`} onClick={() => onPick(i)}>
            <span className="track">
              <span className="figure">{s.stopped ? '>' : ''}{short(s.work)}</span>
              <span className="bar" style={{ '--height': height(i) } as React.CSSProperties} />
            </span>
            <span className="name">{s.title}</span>
          </button>
        ))}
      </div>
    </figure>
  )
}

const short = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}K` : count(n))

function Advice({ analysis, onAdd }: { analysis: Analysis; onAdd: (key: IndexKey) => void }) {
  const { advice, hints, steps } = analysis
  if (!advice.length && !hints.length) return null
  const now = steps[steps.length - 1].work
  return (
    <section className="band split advice">
      <div className="lead">
        <div className="claim">
          <h2>Make it faster still.</h2>{' '}
          {advice.length > 0 && <p>The engine tried an index on every column that could help. {advice.length > 1 ? 'These work best.' : 'This one works.'}</p>}
        </div>
      </div>
      <div className="rows">
        {advice.slice(0, 3).map((a) => (
          <div key={`${a.table}.${a.column}`}>
            <p>An index on <code>{a.table}.{a.column}</code> would take this from {count(now)} to <b>{count(a.work)}</b> row operations.</p>
            <button onClick={() => onAdd({ table: a.table, column: a.column })}>Add index</button>
          </div>
        ))}
        {hints.map((h) => <div key={h}><p><Prose text={h} /></p></div>)}
      </div>
    </section>
  )
}
