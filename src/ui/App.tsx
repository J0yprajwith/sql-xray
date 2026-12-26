import { useEffect, useRef, useState } from 'react'
import { EXAMPLES } from '../data/examples.ts'
import { COLUMNS, DEFAULT_INDEXES, ROW_COUNTS } from '../data/tiffin.ts'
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
  const [ran, setRan] = useState(EXAMPLES[0].sql)
  const [indexes, setIndexes] = useState<IndexKey[]>(DEFAULT_INDEXES)
  const [disabled, setDisabled] = useState<RuleId[]>([])
  const [stage, setStage] = useState<TracedStep['id']>('written')
  const { analysis, error, busy, run } = useEngine()

  useEffect(() => run({ sql: ran, indexes, disabled }), [run, ran, indexes, disabled])

  const runQuery = (text: string) => {
    setStage('written')
    setRan(text)
    if (text === ran) run({ sql: text, indexes, disabled })
  }
  const toggleIndex = (key: IndexKey) => {
    setStage('prune') // changing an index is about the final plan, so go there
    setIndexes((all) => (all.some((i) => same(i, key)) ? all.filter((i) => !same(i, key)) : [...all, key]))
  }
  const toggleRule = (id: RuleId) => {
    setStage('prune')
    setDisabled((all) => (all.includes(id) ? all.filter((r) => r !== id) : [...all, id]))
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
                const example = EXAMPLES[Number(e.target.value)]
                setSql(example.sql)
                runQuery(example.sql)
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
          <Editor sql={sql} onChange={setSql} onRun={() => runQuery(sql)} error={error} busy={busy} />
        </section>

        <div className="answer" aria-busy={busy}>
          {analysis ? (
            <>
              <Verdict steps={steps} />
              <Stages steps={steps} at={at} onPick={(i) => setStage(steps[i].id)} />
              <Film key={ran} step={steps[at]} before={steps[at - 1]}>
                <nav aria-label="Step through">
                  <button disabled={at === 0} onClick={() => setStage(steps[at - 1].id)}>Back</button>
                  <button disabled={at === steps.length - 1} onClick={() => setStage(steps[at + 1].id)}>
                    {at === steps.length - 1 ? 'Fully optimized' : `Next: ${steps[at + 1].title.toLowerCase()}`}
                  </button>
                </nav>
              </Film>
              <Advice analysis={analysis} onAdd={toggleIndex} />
              <Results analysis={analysis} />
            </>
          ) : (
            <div className="film waiting">{error ? 'Fix the query to see its plan.' : 'Developing…'}</div>
          )}
        </div>

        <aside>
          <section>
            <h2>Tables</h2>
            <p>Tap a column to add or drop its index.</p>
            {Object.entries(COLUMNS).map(([table, columns]) => (
              <div className="table" key={table}>
                <h3>{table} <small>{rows(ROW_COUNTS[table])}</small></h3>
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

function Verdict({ steps }: { steps: TracedStep[] }) {
  const [first, last] = [steps[0], steps[steps.length - 1]]
  const times = first.work / Math.max(1, last.work)
  const headline = () => {
    if (last.stopped) return 'Still too slow, even optimized'
    if (last.work === 0) return 'Answered without reading a single row'
    if (first.stopped) return `Same answer, at least ${count(times)} times less work`
    if (times >= 10) return `Same answer, ${count(times)} times less work`
    if (times >= 1.15) return `Same answer, ${times.toFixed(1)} times less work`
    return 'This query was already lean'
  }
  return (
    <div className="verdict">
      <h2>{headline()}</h2>
      <p>
        {first.stopped ? <>As written, it was stopped after <b>{count(first.work)}</b> row operations. </> : <>As written, it takes <b>{count(first.work)}</b> row operations. </>}
        {last.stopped ? 'So was the optimized plan. Add a filter, a join condition or an index.' : <>Optimized, it takes <b>{count(last.work)}</b>.</>}
      </p>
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
