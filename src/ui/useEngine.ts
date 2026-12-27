import { useCallback, useEffect, useRef, useState } from 'react'
import { EXAMPLES } from '../data/examples.ts'
import { COLUMNS, DEFAULT_INDEXES, LINKS, ROW_COUNTS } from '../data/tiffin.ts'
import type { DatabaseInfo, Reply, Request, State } from './protocol.ts'
import EngineWorker from './worker.ts?worker&inline'

export interface EngineError {
  message: string
  pos: number | null
  /** What to write instead of the word at `pos`. */
  fix: string | null
}

type Success = Extract<Reply, { ok: true }>
type Unsent<T> = T extends unknown ? Omit<T, 'id'> : never

const START: State = {
  views: [],
  tables: Object.entries(COLUMNS).map(([name, columns]) => ({ name, columns, count: ROW_COUNTS[name] })),
  indexes: DEFAULT_INDEXES,
}

interface Events {
  /** Files were added as tables. */
  onAdded: (table: string) => void
  /** A different database is open now. */
  onOpened: (database: DatabaseInfo, state: State) => void
}

/** Sends work to the worker and keeps the newest answer. Older answers that arrive late are ignored. */
export function useEngine(events: Events) {
  const worker = useRef<Worker | null>(null)
  const latest = useRef(0)
  const handlers = useRef(events)
  handlers.current = events
  const [result, setResult] = useState<Pick<Success, 'analysis' | 'message' | 'before'> | null>(null)
  const [state, setState] = useState<State>(START)
  const [database, setDatabase] = useState<DatabaseInfo>({ id: 'tiffin', title: 'Food delivery', labels: {}, notes: [], links: LINKS, questions: EXAMPLES })
  const [error, setError] = useState<EngineError | null>(null)
  /** A file that couldn't be read. The query and its answer are still fine then. */
  const [fileError, setFileError] = useState<{ message: string; about: 'open' | 'add' } | null>(null)
  const [busy, setBusy] = useState<Request['type'] | null>('run')

  useEffect(() => {
    const failed = () => {
      setBusy(null)
      setError({ message: 'The engine could not start in this browser. Reload the page to try again.', pos: null, fix: null })
    }
    let w: Worker
    try {
      w = new EngineWorker()
    } catch {
      return failed()
    }
    worker.current = w
    w.onmessage = (event: MessageEvent<Reply>) => {
      const reply = event.data
      const now = reply.ok ? reply : reply.state
      const newest = reply.id === latest.current
      // Indexes are switched on the page first, so an answer to something older would switch them back.
      if (now) setState((s) => ({ tables: now.tables, views: now.views, indexes: newest || (reply.ok && reply.database && !reply.added) ? now.indexes : s.indexes }))
      if (reply.ok && reply.database) setDatabase(reply.database)
      if (newest) setBusy(null)
      if (!reply.ok && reply.about !== 'query') return setFileError({ message: reply.message, about: reply.about })
      if (reply.ok && reply.database && !reply.added) {
        // Even if something was asked in the meantime, that was about another database.
        setResult(null)
        setError(null)
        setFileError(null)
        return handlers.current.onOpened(reply.database, reply)
      }
      if (!newest) return
      if (!reply.ok) return setError({ message: reply.message, pos: reply.pos, fix: reply.fix })
      setError(null)
      setFileError(null)
      if (reply.added) return handlers.current.onAdded(reply.added)
      setResult({ analysis: reply.analysis, message: reply.message, before: reply.before })
    }
    w.onerror = failed
    return () => w.terminate()
  }, [])

  const send = useCallback((request: Unsent<Request>) => {
    setBusy(request.type)
    if (request.type !== 'run') setFileError(null)
    worker.current?.postMessage({ ...request, id: ++latest.current } as Request)
  }, [])

  return { result, state, setState, database, error, fileError, busy, send }
}
