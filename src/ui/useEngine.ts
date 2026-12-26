import { useCallback, useEffect, useRef, useState } from 'react'
import { COLUMNS, DEFAULT_INDEXES, ROW_COUNTS } from '../data/tiffin.ts'
import type { Reply, Request, State } from './protocol.ts'
import EngineWorker from './worker.ts?worker&inline'

export interface EngineError {
  message: string
  pos: number | null
}

type Success = Extract<Reply, { ok: true }>
type Unsent<T> = T extends unknown ? Omit<T, 'id'> : never

const START: State = {
  tables: Object.entries(COLUMNS).map(([name, columns]) => ({ name, columns, count: ROW_COUNTS[name] })),
  indexes: DEFAULT_INDEXES,
}

/** Sends work to the worker and keeps the newest answer. Older answers that arrive late are ignored. */
export function useEngine(onLoaded: (table: string) => void) {
  const worker = useRef<Worker | null>(null)
  const latest = useRef(0)
  const loaded = useRef(onLoaded)
  loaded.current = onLoaded
  const [result, setResult] = useState<Pick<Success, 'analysis' | 'message'> | null>(null)
  const [state, setState] = useState<State>(START)
  const [error, setError] = useState<EngineError | null>(null)
  const [busy, setBusy] = useState(true)

  useEffect(() => {
    const w = new EngineWorker()
    worker.current = w
    w.onmessage = (event: MessageEvent<Reply>) => {
      const reply = event.data
      if (reply.ok) setState({ tables: reply.tables, indexes: reply.indexes })
      if (reply.id !== latest.current) return
      setBusy(false)
      if (!reply.ok) return setError({ message: reply.message, pos: reply.pos })
      setError(null)
      setResult({ analysis: reply.analysis, message: reply.message })
      if (reply.loaded) loaded.current(reply.loaded)
    }
    w.onerror = () => {
      setBusy(false)
      setError({ message: 'The engine could not start in this browser. Reload the page to try again.', pos: null })
    }
    return () => w.terminate()
  }, [])

  const send = useCallback((request: Unsent<Request>) => {
    setBusy(true)
    worker.current?.postMessage({ ...request, id: ++latest.current } as Request)
  }, [])

  return { result, state, setState, error, busy, send }
}
