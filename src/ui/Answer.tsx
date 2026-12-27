import { useEffect, useRef, useState } from 'react'
import type { Analysis } from '../engine/index.ts'
import { Prose } from './Film.tsx'
import { rows } from './describe.ts'

const FEW = 5
const STEP = 50

/** The result of the query, or what became of the change it asked for. */
export function Answer({ analysis, done, label }: { analysis: Analysis; done: string | null; label: (name: string) => string }) {
  const { columns, rows: all, total, kind, steps, warnings } = analysis
  const [open, setOpen] = useState(FEW)
  const names = columns.map((c) => label(c.name))
  if (steps[steps.length - 1].stopped) return <p className="outcome">There's no answer, because this query needs too much work. It was stopped before it could freeze the page.</p>
  const notes = warnings.length > 0 && <ul className="notes">{warnings.map((w) => <li key={w}><Prose text={w} /></li>)}</ul>
  if (kind !== 'query') {
    return (
      <div className="results">
        <h2>{done ? 'Done' : 'This query changes the data'}</h2>
        <p className="outcome">{done ?? `Nothing has changed yet. Press Run query to do it.`}</p>
        {notes}
      </div>
    )
  }
  const text = (v: string | number | null) => (v === null ? '' : String(v))
  const csv = () => [names, ...all.map((row) => row.map(text))].map((row) => row.map((v) => (/[",\r\n]|^\s|\s$/.test(v) ? `"${v.replaceAll('"', '""')}"` : v)).join(',')).join('\r\n')
  const tabbed = () => [names, ...all.map((row) => row.map(text))].map((row) => row.map((v) => v.replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\n')
  return (
    <div className="results">
      <h2>Answer <small>{total ? rows(total) : 'no rows match'}</small></h2>
      {notes}
      {all.length > 0 && (
        <div className={all.length === 1 && columns.length <= 4 ? 'scroll solo' : 'scroll'} tabIndex={0} role="region" aria-label="Query result">
          <table>
            <thead><tr>{columns.map((c, i) => <th key={i} scope="col" className={c.type === 'TEXT' ? '' : 'number'}>{names[i]}</th>)}</tr></thead>
            <tbody onClick={unfold}>
              {all.slice(0, open).map((row, i) => (
                <tr key={i}>
                  {row.map((v, j) => <td key={j} className={columns[j].type === 'TEXT' ? '' : 'number'}>{v === null ? <i>NULL</i> : String(v)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {all.length > 0 && (
        <div className="after">
          {all.length > open && (
            <button className="plain" onClick={() => setOpen(open === FEW ? STEP : open + STEP)}>
              {open === FEW && all.length <= STEP ? `Show all ${all.length} rows` : open === FEW ? `Show ${STEP} rows` : `Show ${Math.min(STEP, all.length - open)} more`}
            </button>
          )}
          {open > FEW && <button className="plain" onClick={() => setOpen(FEW)}>Show only {FEW} rows</button>}
          <CopyButton text={tabbed} done="Copied">Copy table</CopyButton>
          <button className="link" onClick={() => download('answer.csv', csv())}>Download CSV</button>
        </div>
      )}
      {all.length < total && <p className="soft">Only the first {rows(all.length)} are kept here, and in what you copy or download.</p>}
    </div>
  )
}

/** Long text is cut short. A tap on it shows all of it, and another tap folds it again. */
function unfold(e: React.MouseEvent) {
  const cell = (e.target as Element).closest('td')
  if (cell && (cell.classList.contains('whole') || cell.scrollWidth > cell.clientWidth)) cell.classList.toggle('whole')
}

/** Copies text, and says so on the button for a moment. */
export function CopyButton({ text, done, children }: { text: () => string; done: string; children: React.ReactNode }) {
  const [state, setState] = useState<'ready' | 'done' | 'failed'>('ready')
  const timer = useRef(0)
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <button
      className="link"
      type="button"
      onClick={async () => {
        setState((await copy(text())) ? 'done' : 'failed')
        clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setState('ready'), 2500)
      }}
    >
      <span aria-live="polite">{state === 'done' ? done : state === 'failed' ? "The browser didn't allow it" : children}</span>
    </button>
  )
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // Embedded pages often can't use the clipboard directly, but can still copy what's selected.
    const area = document.createElement('textarea')
    area.value = text
    area.style.cssText = 'position:fixed;opacity:0'
    document.body.append(area)
    area.select()
    const copied = document.execCommand('copy')
    area.remove()
    return copied
  }
}

function download(name: string, text: string) {
  // Excel needs the mark at the start to read accents and other scripts correctly.
  const url = URL.createObjectURL(new Blob(['\ufeff', text], { type: 'text/csv;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
