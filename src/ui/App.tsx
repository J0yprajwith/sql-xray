import { useEffect, useRef, useState } from 'react'
import { EXAMPLES } from '../data/examples.ts'
import { DEFAULT_INDEXES } from '../data/tiffin.ts'
import { RULES } from '../engine/index.ts'
import type { Analysis, RuleId, TracedStep } from '../engine/index.ts'
import { Editor } from './Editor.tsx'
import { Film, Prose } from './Film.tsx'
import { count, rows } from './describe.ts'
import type { IndexKey } from './protocol.ts'
import { useEngine } from './useEngine.ts'

const same = (a: IndexKey, b: IndexKey) => a.table === b.table && a.column === b.column

export function App() {
  const [sql, setSql] = useState(EXAMPLES[0].sql)
  /** The last statement that was run, and how many times something has been run. */
  const [ran, setRan] = useState({ sql: EXAMPLES[0].sql, n: 0 })
  const [disabled, setDisabled] = useState<RuleId[]>([])
  const [stage, setStage] = useState<TracedStep['id']>('written')
  const { result, state, setState, error, busy, send } = useEngine((table) => runQuery(`SELECT *\nFROM ${table}\nLIMIT 20`, false))
  const { tables, indexes } = state
  const analysis = result?.analysis ?? null

  /** Only the Run button applies changes. Picking an example or trying an index just shows the plan. */
  const runQuery = (text: string, apply: boolean) => {
    setSql(text)
    setStage('written')
    setRan(({ n }) => ({ sql: text, n: n + 1 }))
    send({ type: 'run', sql: text, indexes, disabled, apply })
  }
  // What changed is about the final plan, so go there and run the same query again.
  const again = (change: { indexes?: IndexKey[]; disabled?: RuleId[] }) => {
    setStage('prune')
    send({ type: 'run', sql: ran.sql, indexes, disabled, apply: false, ...change })
  }
  useEffect(() => send({ type: 'run', sql: EXAMPLES[0].sql, indexes: state.indexes, disabled: [], apply: false }), [send])

  const toggleIndex = (key: IndexKey) => {
    const next = indexes.some((i) => same(i, key)) ? indexes.filter((i) => !same(i, key)) : [...indexes, key]
    setState({ tables, indexes: next })
    again({ indexes: next })
  }
  const toggleRule = (id: RuleId) => {
    const next = disabled.includes(id) ? disabled.filter((r) => r !== id) : [...disabled, id]
    setDisabled(next)
    again({ disabled: next })
  }
  const reset = () => {
    send({ type: 'reset' })
    setSql(EXAMPLES[0].sql)
    setStage('written')
    setRan(({ n }) => ({ sql: EXAMPLES[0].sql, n: n + 1 }))
    send({ type: 'run', sql: EXAMPLES[0].sql, indexes: DEFAULT_INDEXES, disabled, apply: false })
  }

  const steps = analysis?.steps ?? []
  const found = steps.findIndex((s) => s.id === stage)
  const at = found >= 0 ? found : steps.length - 1

  return (
    <>
      <header>
        <h1>SQL X-Ray</h1>
        <p>See what a database does to your query before it runs it.</p>
      </header>
      <main>
        <section className="ask" aria-label="Your query">
          <label className="examples">
            <span>Example</span>
            <select
              id="example"
              value={EXAMPLES.findIndex((e) => e.sql === sql)}
              onChange={(e) => {
                runQuery(EXAMPLES[Number(e.target.value)].sql, false)
              }}
            >
              <option value={-1} disabled>Your own query</option>
              {[...new Set(EXAMPLES.map((e) => e.group))].map((group) => (
                <optgroup key={group} label={group}>
                  {EXAMPLES.map((e, i) => e.group === group && <option key={e.title} value={i}>{e.title}</option>)}
                </optgroup>
              ))}
            </select>
          </label>
          <Editor sql={sql} onChange={setSql} onRun={() => runQuery(sql, true)} error={error} busy={busy} />
        </section>

        <div className="answer" aria-busy={busy}>
          {analysis ? (
            <>
              <Verdict analysis={analysis} done={result!.message} />
              <Stages steps={steps} at={at} onPick={(i) => setStage(steps[i].id)} />
              <Film key={ran.n} step={steps[at]} before={steps[at - 1]}>
                <nav aria-label="Step through">
                  <button disabled={at === 0} onClick={() => setStage(steps[at - 1].id)}>Back</button>
                  <button disabled={at === steps.length - 1} onClick={() => setStage(steps[at + 1].id)}>
                    {at === steps.length - 1 ? 'Fully optimized' : `Next: ${steps[at + 1].title.toLowerCase()}`}
                  </button>
                </nav>
              </Film>
              <Advice analysis={analysis} onAdd={toggleIndex} />
              {analysis.kind === 'query' && <Results analysis={analysis} />}
            </>
          ) : (
            <div className="film waiting">
              {error ? 'Fix the query to see its plan.' : result?.message ?? (result ? 'This changes tables or indexes, so it has no plan. Press Run query to do it.' : 'Developing…')}
            </div>
          )}
        </div>

        <aside>
          <section>
            <h2>Tables</h2>
            <p>Tap a column to add or drop its index.</p>
            {tables.map(({ name: table, columns, count: n }) => (
              <div className="table" key={table}>
                <h3>{table} <small>{rows(n)}</small></h3>
                <div className="chips">
                  {columns.map(({ name }) => {
                    const key = { table, column: name }
                    const on = indexes.some((i) => same(i, key))
                    return (
                      <button key={name} aria-pressed={on} aria-label={`Index on ${table}.${name}`} onClick={() => toggleIndex(key)}>
                        {name}
                      </button>
                    )
                  })}
                </div>
              </div>
            ))}
            <FilePicker onPick={(name, text) => send({ type: 'csv', name, text })} />
            <button className="plain" onClick={reset}>Put the sample data back</button>
          </section>
          <section>
            <h2>Optimizer rules</h2>
            <p>Switch one off to see what it was worth.</p>
            <div className="chips">
              {RULES.map((r) => (
                <button key={r.id} aria-pressed={!disabled.includes(r.id)} onClick={() => toggleRule(r.id)}>{r.title}</button>
              ))}
            </div>
          </section>
        </aside>
      </main>
      <footer>
        <p>
          The parser, B+ tree, optimizer and executor are written from scratch and run in this page. Nothing is sent anywhere.
          Tiffin, the food delivery company in the data, is made up.
        </p>
      </footer>
    </>
  )
}

/** Loads a CSV file as a table. The file is read in the browser and goes no further. */
function FilePicker({ onPick }: { onPick: (name: string, text: string) => void }) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <input
        ref={input}
        id="csv"
        type="file"
        accept=".csv,text/csv"
        hidden
        onChange={async (e) => {
          const file = e.target.files?.[0]
          e.target.value = '' // so the same file can be picked again
          if (file) onPick(file.name, await file.text())
        }}
      />
      <button className="plain" onClick={() => input.current?.click()}>Add your own table from a CSV file</button>
    </>
  )
}

function Verdict({ analysis, done }: { analysis: Analysis; done: string | null }) {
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
    return kind === 'query' ? 'This query was already lean' : 'This change was already lean'
  }
  return (
    <div className="verdict">
      <h2>{headline()}</h2>
      <p>
        {first.stopped ? <>As written, it was stopped after <b>{count(first.work)}</b> row operations. </> : <>As written, it takes <b>{count(first.work)}</b> row operations. </>}
        {last.stopped ? 'So was the optimized plan. Add a filter, a join condition or an index.' : <>Optimized, it takes <b>{count(last.work)}</b>.</>}
      </p>
      {kind !== 'query' && !last.stopped && <p className="outcome">{done ?? 'Nothing has changed yet. Press Run query to do it.'}</p>}
    </div>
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
      <figcaption>Row operations after each step, on a log scale</figcaption>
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
    <section className="advice">
      <h2>Make it faster still</h2>
      {advice.slice(0, 3).map((a) => (
        <div key={`${a.table}.${a.column}`}>
          <p>An index on <code>{a.table}.{a.column}</code> would take this from {count(now)} to <b>{count(a.work)}</b> row operations.</p>
          <button onClick={() => onAdd({ table: a.table, column: a.column })}>Add index</button>
        </div>
      ))}
      {hints.map((h) => <p key={h}><Prose text={h} /></p>)}
    </section>
  )
}

const SHOWN = 50

function Results({ analysis }: { analysis: Analysis }) {
  const { columns, rows: all } = analysis
  return (
    <section className="results">
      <h2>{all.length ? rows(all.length) : 'No rows'}</h2>
      {all.length > 0 && (
        <div className="scroll" tabIndex={0} role="region" aria-label="Query result">
          <table>
            <thead><tr>{columns.map((c, i) => <th key={i} className={c.type === 'TEXT' ? '' : 'number'}>{c.name}</th>)}</tr></thead>
            <tbody>
              {all.slice(0, SHOWN).map((row, i) => (
                <tr key={i}>
                  {row.map((v, j) => <td key={j} className={columns[j].type === 'TEXT' ? '' : 'number'}>{v === null ? <i>NULL</i> : String(v)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {all.length > SHOWN && <p>Showing the first {SHOWN}.</p>}
    </section>
  )
}
