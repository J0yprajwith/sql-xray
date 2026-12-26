import { useEffect, useRef, useState } from 'react'
import { EXAMPLES } from '../data/examples.ts'
import { RULES, written } from '../engine/index.ts'
import type { Analysis, RuleId, TracedStep } from '../engine/index.ts'
import { Editor } from './Editor.tsx'
import { Film, Prose } from './Film.tsx'
import { count, rows } from './describe.ts'
import type { DatabaseId, IndexKey } from './protocol.ts'
import { useEngine } from './useEngine.ts'

const same = (a: IndexKey, b: IndexKey) => a.table === b.table && a.column === b.column
const OWN = -1
/** With more tables than this, the page lists the first few and offers the rest. */
const MANY = 12

/** Something the reader switched on or off, and how much work the plan took before that. */
interface Tweak {
  kind: 'index' | 'rule'
  what: string
  before: number | null
}

export function App() {
  /** Position in the list of questions. It stays the same while the reader edits the query. */
  const [example, setExample] = useState(0)
  const [sql, setSql] = useState(EXAMPLES[0].sql)
  /** The last statement that was run, and how many times something has been run. */
  const [ran, setRan] = useState({ sql: EXAMPLES[0].sql, n: 0 })
  const [disabled, setDisabled] = useState<RuleId[]>([])
  const [stage, setStage] = useState<TracedStep['id']>('written')
  const [tweak, setTweak] = useState<Tweak | null>(null)
  const top = useRef<HTMLElement>(null)
  const answer = useRef<HTMLDivElement>(null)
  const verdict = useRef<HTMLDivElement>(null)
  const [allTables, setAllTables] = useState(false)
  const { result, state, setState, database, error, fileError, busy, send } = useEngine({
    onAdded: (table) => openTable(table),
    onOpened: ({ questions }, fresh) => {
      setAllTables(false)
      setDisabled([])
      setExample(questions.length ? 0 : OWN)
      runQuery(questions[0]?.sql ?? `SELECT *\nFROM ${written(fresh.tables[0].name)}\nLIMIT 20`, false, fresh.indexes, [])
    },
  })
  const { questions, labels } = database
  const label = (name: string) => labels[name] ?? name
  const inSql = (name: string) => (written(name) === name ? label(name) : written(name))
  const [opened, setOpened] = useState<string | null>(null)
  if (database.id === 'own' && opened !== database.title) setOpened(database.title)
  const { tables, indexes } = state
  const analysis = result?.analysis ?? null

  /** Only the Run button applies changes. Picking an example or trying an index just shows the plan. */
  const runQuery = (text: string, apply: boolean, using = indexes, off = disabled) => {
    setSql(text)
    setStage('written')
    setTweak(null)
    setRan(({ n }) => ({ sql: text, n: n + 1 }))
    send({ type: 'run', sql: text, indexes: using, disabled: off, apply })
  }
  const pick = (i: number) => {
    setExample(i)
    if (i === OWN) setSql('')
    else runQuery(questions[i].sql, false)
  }
  const openTable = (table: string) => {
    setExample(OWN)
    runQuery(`SELECT *\nFROM ${inSql(table)}\nLIMIT 20`, false)
    show(answer.current)
  }
  /** Runs the same query again and goes to the step where the change shows. If there's no such step, that's the final plan. */
  const again = (kind: Tweak['kind'], what: string, change: { indexes?: IndexKey[]; disabled?: RuleId[] }) => {
    const now = analysis?.steps.at(-1)
    setTweak({ kind, what, before: now && !now.stopped ? now.work : null })
    setStage(kind === 'index' ? 'index' : 'prune')
    send({ type: 'run', sql: ran.sql, indexes, disabled, apply: false, ...change })
  }
  useEffect(() => send({ type: 'run', sql: EXAMPLES[0].sql, indexes: state.indexes, disabled: [], apply: false }), [send])

  const toggleIndex = (key: IndexKey) => {
    const had = indexes.some((i) => same(i, key))
    const next = had ? indexes.filter((i) => !same(i, key)) : [...indexes, key]
    setState({ tables, indexes: next })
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

  const steps = analysis?.steps ?? []
  const found = steps.findIndex((s) => s.id === stage)
  const at = found >= 0 ? found : steps.length - 1
  const chosen = questions[example] // undefined for a query of their own
  const next = chosen && questions[example + 1]
  const total = tables.reduce((sum, t) => sum + t.count, 0)
  const listed = allTables ? tables : tables.slice(0, MANY)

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
        <p>Ask a question in SQL. See the answer, and how the database found it.</p>
        <nav aria-label="Site">
          <a href="https://github.com/J0yprajwith/sql-xray" target="_blank" rel="noopener"><span>Code on&nbsp;</span>GitHub</a>
          <ThemeSwitch />
        </nav>
      </header>
      <main aria-busy={!!busy}>
        <div className="band split first">
          <section className="ask" aria-label="Your question" ref={top}>
            <div className="source">
              <label className="examples">
                <span>Database</span>
                <select id="database" value={database.id} onChange={(e) => send({ type: 'switch', to: e.target.value as DatabaseId })}>
                  <option value="tiffin">Food delivery (sample)</option>
                  <option value="bank">Banking (sample)</option>
                  {opened && <option value="own">{opened}</option>}
                </select>
              </label>
              <FilePicker id="open" accept=".db,.db3,.sqlite,.sqlite3,.s3db,.sql,.dump,.csv,.tsv,.txt,.gz" onPick={openFiles}>
                {busy === 'open' ? 'Opening…' : 'Open your own'}
              </FilePicker>
            </div>
            {fileError?.about === 'open' && <p className="error" role="alert"><Prose text={fileError.message} /></p>}
            {database.id === 'own' && (
              <div className="loaded">
                <p>
                  {count(tables.length)} table{tables.length === 1 ? '' : 's'}, {rows(total)}. The file stays in this browser tab.
                  {questions.length > 0 && ' The questions below were written from its tables automatically, so check that they make sense for your data.'}
                </p>
                {database.notes.length > 0 && <ul>{database.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
              </div>
            )}
            <label className="examples">
              <span>Pick a question</span>
              <select id="example" value={example} onChange={(e) => pick(Number(e.target.value))}>
                {[...new Set(questions.map((e) => e.group))].map((group) => (
                  <optgroup key={group} label={group}>
                    {questions.map((e, i) => e.group === group && <option key={e.title} value={i}>{e.title}</option>)}
                  </optgroup>
                ))}
                <option value={OWN}>Write my own query</option>
              </select>
            </label>
            <p className="about">
              {chosen ? chosen.about : 'Start with SELECT and the columns you want, then FROM and a table. These are the tables and their columns:'}
            </p>
            {!chosen && (
              <dl className="crib">
                {tables.slice(0, MANY).map((t) => <div key={t.name}><dt>{inSql(t.name)}</dt><dd>{t.columns.map((c) => inSql(c.name)).join(', ')}</dd></div>)}
                {tables.length > MANY && <div><dt /><dd>and {count(tables.length - MANY)} more, listed under Tables</dd></div>}
              </dl>
            )}
            <Editor
              sql={sql}
              onChange={setSql}
              onRun={() => runQuery(sql, true)}
              onUndo={chosen && sql !== chosen.sql ? () => runQuery(chosen.sql, false) : undefined}
              error={error}
              busy={busy === 'run'}
            />
            {chosen?.tryThis && <p className="try"><b>Try this.</b> {chosen.tryThis}</p>}
          </section>
          <section className="answer" aria-label="Answer" ref={answer}>
            {analysis ? (
              <>
                {error && <p className="outcome">Your last change has a mistake in it, so this is still the answer to the query before it.</p>}
                <Answer key={ran.n} analysis={analysis} done={result!.message} label={label} />
              </>
            ) : (
              <p className="outcome">
                {error ? 'Fix the query to see its answer.' : result?.message ?? (result ? 'This changes tables or indexes, so it has no plan. Press Run query to do it.' : 'Working it out…')}
              </p>
            )}
          </section>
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
            <Film key={ran.n} step={steps[at]} before={steps[at - 1]} place={steps.length > 1 ? `step ${at + 1} of ${steps.length}` : ''}>
              {steps.length > 1 && (
                <nav aria-label="Step through">
                  <button disabled={at === 0} onClick={() => setStage(steps[at - 1].id)}>Back</button>
                  <button disabled={at === steps.length - 1} onClick={() => setStage(steps[at + 1].id)}>
                    {at === steps.length - 1 ? 'Fully optimized' : `Next: ${steps[at + 1].title.toLowerCase()}`}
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
                <span>Next question</span>
                <strong>{next.title}</strong>
              </button>
            )}
          </>
        )}

        <section className="band split shelf">
          <div className="lead">
            <h2>Tables</h2>
            <p>
              Tap a column to add or remove its index. An index is a sorted copy of that column, so the database can jump to a value
              instead of reading every row.
            </p>
            <p><Tick /> has an index</p>
            {effect('index')}
            <div className="actions">
              <FilePicker id="add" accept=".csv,.tsv,.txt,text/csv" onPick={(files) => files.length && send({ type: 'add', files })}>
                {busy === 'add' ? 'Adding…' : 'Add a CSV file as a table'}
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
                <dt>Excel and others</dt><dd>Save each sheet or table as CSV and open them all together.</dd>
              </dl>
              <p>It keeps up to 50,000 rows of each table. A web page can't connect to a running database server, so it needs a file.</p>
            </details>
          </div>
          <div className="rows">
            {listed.map(({ name: table, columns, count: n }) => (
              <div className="table" key={table}>
                <h3>{label(table)} <small>{rows(n)}</small></h3>
                <div className="chips">
                  {columns.map(({ name }) => {
                    const key = { table, column: name }
                    const on = indexes.some((i) => same(i, key))
                    return (
                      <button key={name} aria-pressed={on} aria-label={`Index on ${table}.${name}`} onClick={() => toggleIndex(key)}>
                        {on && <Tick />}{label(name)}
                      </button>
                    )
                  })}
                </div>
                <button className="link" aria-label={`See rows of ${table}`} onClick={() => openTable(table)}>See rows</button>
              </div>
            ))}
            {listed.length < tables.length && <div><button className="link" onClick={() => setAllTables(true)}>Show all {count(tables.length)} tables</button></div>}
          </div>
        </section>
        <section className="band split rules">
          <div className="lead">
            <h2>Switch off an optimization</h2>
            <p>These are the tricks the optimizer knows. Tap one to switch it off, and see what it was worth.</p>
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
        <p>The parser, B+ tree, optimizer and executor are written from scratch and run in this page. Nothing is sent anywhere.</p>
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
        accept={accept}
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
      <h2>{headline()}</h2>
      <p>
        {cost()}
      </p>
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
          <button key={s.id} role="tab" aria-selected={i === at} tabIndex={i === at ? 0 : -1} aria-label={`${s.title}: ${count(s.work)} row operations`} onClick={() => onPick(i)}>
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
        <h2>Make it faster still</h2>
        {advice.length > 0 && <p>The engine tried an index on every column that could help this query. {advice.length > 1 ? 'These work best.' : 'This one works.'}</p>}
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

const FEW = 5
const MOST = 50

/** The result of the query, or what became of the change it asked for. */
function Answer({ analysis, done, label }: { analysis: Analysis; done: string | null; label: (name: string) => string }) {
  const { columns, rows: all, kind, steps } = analysis
  const [open, setOpen] = useState(false)
  const shown = all.slice(0, open ? MOST : FEW)
  if (steps[steps.length - 1].stopped) return null // the verdict says so
  if (kind !== 'query') {
    return (
      <div className="results">
        <h2>{done ? 'Done' : 'This query changes the data'}</h2>
        <p className="outcome">{done ?? 'Nothing has changed yet. Press Run query to do it.'}</p>
      </div>
    )
  }
  return (
    <div className="results">
      <h2>Answer <small>{all.length ? rows(all.length) : 'no rows match'}</small></h2>
      {all.length > 0 && (
        <div className={all.length === 1 && columns.length <= 4 ? 'scroll solo' : 'scroll'} tabIndex={0} role="region" aria-label="Query result">
          <table>
            <thead><tr>{columns.map((c, i) => <th key={i} className={c.type === 'TEXT' ? '' : 'number'}>{label(c.name)}</th>)}</tr></thead>
            <tbody>
              {shown.map((row, i) => (
                <tr key={i}>
                  {row.map((v, j) => <td key={j} className={columns[j].type === 'TEXT' ? '' : 'number'}>{v === null ? <i>NULL</i> : String(v)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {all.length > FEW && (
        <button className="plain" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? `Show only ${FEW} rows` : all.length > MOST ? `Show the first ${MOST} rows` : `Show all ${all.length} rows`}
        </button>
      )}
    </div>
  )
}
