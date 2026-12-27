import { useMemo, useRef } from 'react'
import { tokenize } from '../engine/lexer.ts'
import type { EngineError } from './useEngine.ts'

const KEYWORDS = new Set(
  `select distinct from join inner left outer cross on where group by having order asc desc limit offset as and or not in is null
   like between case when then else end true false cast with union all intersect except exists right full
   over partition rows range groups unbounded preceding following current row recursive values using natural filter nulls first last
   window escape insert into update set delete create drop table index if integer real text alter add rename column view replace primary key unique
   default check references truncate explain ilike regexp interval any some fetch only rowcount varchar int date`.split(/\s+/),
)

interface Piece {
  text: string
  kind: string
}

/** Colour the query. If it doesn't even tokenize, show it plain instead of hiding it. */
function highlight(sql: string, errorAt: number | null): Piece[] {
  let tokens
  try {
    tokens = tokenize(sql).filter((t) => t.type !== 'end')
  } catch {
    tokens = null
  }
  const pieces: Piece[] = []
  let at = 0
  for (const t of tokens ?? []) {
    if (t.pos > at) pieces.push({ text: sql.slice(at, t.pos), kind: 'gap' })
    const kind = t.type === 'word' && KEYWORDS.has(t.text.toLowerCase()) ? 'keyword' : t.type === 'string' ? 'string' : t.type === 'int' || t.type === 'real' ? 'number' : ''
    pieces.push({ text: sql.slice(t.pos, t.end), kind: t.pos === errorAt ? `${kind} wrong` : kind })
    at = t.end
  }
  pieces.push({ text: sql.slice(at) + '\n', kind: tokens ? 'gap' : '' }) // the extra line keeps both layers the same height
  return pieces
}

interface Props {
  sql: string
  /** Puts the example back the way it was. Only there once it has been changed. */
  onUndo?: () => void
  onChange: (sql: string) => void
  onRun: () => void
  /** Runs the query with a mistake corrected. */
  onFix: (sql: string) => void
  error: EngineError | null
  busy: boolean
  /** More buttons for the row below the query. */
  children?: React.ReactNode
}

export function Editor({ sql, onChange, onRun, onUndo, onFix, error, busy, children }: Props) {
  const back = useRef<HTMLPreElement>(null)
  const pieces = useMemo(() => highlight(sql, error?.pos ?? null), [sql, error])
  // Only offer the correction while the word it's about is still there.
  const wrong = error?.fix ? pieces.find((p) => p.kind.endsWith('wrong')) : undefined

  return (
    <form
      className="editor"
      onSubmit={(e) => {
        e.preventDefault()
        onRun()
      }}
    >
      <div className="paper">
        <pre ref={back} aria-hidden="true">
          {pieces.map((p, i) => (p.kind === 'gap' ? p.text : <span key={i} className={p.kind}>{p.text}</span>))}
        </pre>
        <textarea
          id="sql"
          aria-label="SQL query"
          aria-invalid={!!error}
          aria-describedby={error ? 'sql-error' : undefined}
          value={sql}
          rows={Math.max(4, sql.split('\n').length)}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          wrap="off"
          placeholder={'SELECT name, city\nFROM customers\nLIMIT 5'}
          onChange={(e) => onChange(e.target.value)}
          onScroll={(e) => back.current && (back.current.scrollLeft = e.currentTarget.scrollLeft)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              onRun()
            }
          }}
        />
      </div>
      {error && (
        <div className="mistake">
          <p id="sql-error" className="error" role="alert">{error.message}</p>
          {wrong && (
            <button type="button" className="plain" onClick={() => onFix(sql.slice(0, error.pos!) + error.fix + sql.slice(error.pos! + wrong.text.length))}>
              Change {wrong.text} to {error.fix}
            </button>
          )}
        </div>
      )}
      <button className="run" type="submit">{busy ? 'Running…' : 'Run query'}</button>
      {onUndo ? <button className="link" type="button" onClick={onUndo}>Undo my changes</button> : <span className="keys">or Ctrl + Enter</span>}
      {children}
    </form>
  )
}
