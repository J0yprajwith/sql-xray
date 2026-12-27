import { useLayoutEffect, useRef, useState } from 'react'
import type { TracedStep } from '../engine/index.ts'
import { count, detail, explain, rows, surprise, term, title } from './describe.ts'
import { layout } from './layout.ts'
import type { Placed } from './layout.ts'

const HEIGHT = 58
const GAP_Y = 36
const GAP_X = 26
const TOP = 6

/** Wraps the parts of a note that are in `backticks` in <code>. */
export function Prose({ text }: { text: string }) {
  return text.split('`').map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part))
}

interface Props {
  step: TracedStep
  before?: TracedStep
  /** Where this step comes in the optimization, such as "step 2 of 5". */
  place: string
  children?: React.ReactNode
}

export function Film({ step, before, place, children }: Props) {
  const plate = useRef<HTMLDivElement>(null)
  const [space, setSpace] = useState(400)
  const [picked, setPicked] = useState<string | null>(null)
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setSpace(entry.contentRect.width))
    observer.observe(plate.current!)
    return () => observer.disconnect()
  }, [])

  const { nodes, cols, depth } = layout(step.plan)
  const width = Math.min(260, Math.max(132, (space - GAP_X * (cols - 1) - 4) / cols))
  const x = (n: Placed) => n.col * (width + GAP_X) + 2
  const y = (n: Placed) => n.depth * (HEIGHT + GAP_Y) + TOP

  const workOf = (n: Placed) => step.stats.get(n.plan.uid)?.work ?? 0
  const rowsOf = (n: Placed) => step.stats.get(n.plan.uid)?.rows ?? 0
  const hottest = nodes.reduce((a, b) => (workOf(b) > workOf(a) ? b : a))
  const share = (n: Placed) => (step.work ? workOf(n) / step.work : 0)
  const marked = share(hottest) >= 0.3 ? hottest : null
  const selected = nodes.find((n) => n.key === picked) ?? hottest

  return (
    <section className="film" id="plan" role="tabpanel" aria-label={`Query plan, ${step.title}`}>
      <div className="reading">
        <h2>{step.title} <small>{place}</small></h2>
        <p>{step.why}</p>
        {step.notes.length > 0 && (
          <ul>
            {step.notes.map((note) => <li key={note}><Prose text={note} /></li>)}
          </ul>
        )}
        {before && !before.stopped && !step.stopped && (
          <dl>
            <Change name="Row operations" from={before.work} to={step.work} />
            {step.id === 'prune' && <Change name="Values passed along" from={before.moved} to={step.moved} />}
          </dl>
        )}
        {children}
      </div>

      <div className="plate" ref={plate}>
        <p className="guide">Read this from the bottom up. Rows start in the tables and flow up to your answer, and a thicker line carries more of them. Tap a box to see what it does.</p>
        <div className="spine" style={{ width: cols * (width + GAP_X) - GAP_X + 4, height: depth * (HEIGHT + GAP_Y) - GAP_Y + TOP + 14 }}>
          <svg aria-hidden="true">
            {nodes.map((n) => n.parent && <Bone key={n.key} {...ends(n, n.parent)} rows={rowsOf(n)} />)}
          </svg>
          {nodes.map((n) => (
            <button
              key={n.key}
              className={`vertebra${share(n) >= 0.3 ? ' dense' : ''}`}
              aria-pressed={n === selected}
              style={{ width, height: HEIGHT, transform: `translate(${x(n)}px, ${y(n)}px)`, '--density': Math.sqrt(share(n)) } as React.CSSProperties}
              onClick={() => setPicked(n.key)}
            >
              <strong>{title(n.plan)}</strong>
              <code>{detail(n.plan)}</code>
            </button>
          ))}
          {nodes.map((n) => n.parent && (
            <span key={n.key} className="flow" style={{ transform: n.rib ? `translate(${x(n) + 2}px, ${y(n) - 19}px)` : `translate(${x(n) + width / 2 + 12}px, ${y(n) - 25}px)` }}>
              {rows(rowsOf(n))}
            </span>
          ))}
          {marked && (
            <div className={marked.rib ? 'pencil side' : 'pencil'} style={{ width, transform: `translate(${x(marked)}px, ${y(marked)}px)` }}>
              <svg viewBox="0 0 220 80" preserveAspectRatio="none" aria-hidden="true">
                <path pathLength="1" d="M30 12C80 2 160 1 196 14c22 9 23 38 4 50C168 79 58 80 20 68-4 58-2 24 26 13 58 3 118 2 150 6" />
              </svg>
              <span>{Math.round(share(marked) * 100)}%{width > 175 && ' of work'}</span>
            </div>
          )}
        </div>
      </div>

      <Finding node={selected} step={step} share={share(selected)} />
    </section>
  )

  /** The spine runs up through the middle. A rib runs straight across to the join it belongs to. */
  function ends(n: Placed, parent: Placed): { from: [number, number]; to: [number, number] } {
    if (n.rib) return { from: [x(n), y(n) + HEIGHT / 2], to: [x(parent) + width, y(n) + HEIGHT / 2] }
    return { from: [x(n) + width / 2, y(n)], to: [x(n) + width / 2, y(parent) + HEIGHT] }
  }
}

function Change({ name, from, to }: { name: string; from: number; to: number }) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>{from === to ? <>{count(to)} <small>no change</small></> : <><small>{count(from)} to </small>{count(to)}</>}</dd>
    </div>
  )
}

function Bone({ from, to, rows }: { from: [number, number]; to: [number, number]; rows: number }) {
  const d = `M${from.join(' ')}L${to.join(' ')}`
  // Ten times the rows adds the same thickness every time, so 5 rows and 5 million both fit.
  const strokeWidth = rows ? 1.5 + 2 * Math.log10(rows) : 1
  return <path d={d} style={{ d: `path("${d}")`, strokeWidth } as React.CSSProperties} strokeDasharray={rows ? undefined : '3 4'} />
}

function Finding({ node, step, share }: { node: Placed; step: TracedStep; share: number }) {
  const stats = step.stats.get(node.plan.uid) ?? { rows: 0, work: 0 }
  const estimate = step.estimates.get(node.plan.uid)
  const miss = step.stopped ? null : surprise(estimate, stats)
  const name = term(node.plan)
  return (
    <div className="finding" aria-live="polite">
      <h3>{title(node.plan)}</h3>
      {detail(node.plan) && <code>{detail(node.plan)}</code>}
      <p>{explain(node.plan)}</p>
      {name && <p className="term">Databases call this {/^[aeiou]/.test(name) ? 'an' : 'a'} <b>{name}</b>.</p>}
      <dl>
        <div><dt>Work</dt><dd>{count(stats.work)}{share >= 0.005 && <small> {Math.round(share * 100)}%</small>}</dd></div>
        <div><dt>Rows passed up</dt><dd>{count(stats.rows)} <small>expected {count(estimate?.rows ?? 0)}</small></dd></div>
      </dl>
      {miss && <p className="miss">{miss}</p>}
    </div>
  )
}
