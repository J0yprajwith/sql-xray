import { useCallback, useEffect, useRef, useState } from 'react'
import type { Analysis } from '../engine/index.ts'
import type { Reply, Request } from './protocol.ts'
import EngineWorker from './worker.ts?worker&inline'

export interface EngineError {
  message: string
  pos: number | null
}

/** Sends queries to the worker and keeps the newest answer. Older answers that arrive late are ignored. */
export function useEngine() {
  const worker = useRef<Worker | null>(null)
  const latest = useRef(0)
  const [analysis, setAnalysis] = useState<Analysis | null>(null)
  const [error, setError] = useState<EngineError | null>(null)
  const [busy, setBusy] = useState(true)

  useEffect(() => {
    const w = new EngineWorker()
    worker.current = w
    w.onmessage = (event: MessageEvent<Reply>) => {
      const reply = event.data
      if (reply.id !== latest.current) return
      setBusy(false)
      if (reply.ok) {
        setAnalysis(reply.analysis)
        setError(null)
      } else setError({ message: reply.message, pos: reply.pos })
    }
    w.onerror = () => {
      setBusy(false)
      setError({ message: 'The engine could not start in this browser. Reload the page to try again.', pos: null })
    }
    return () => w.terminate()
  }, [])

  const run = useCallback((request: Omit<Request, 'id'>) => {
    setBusy(true)
    worker.current?.postMessage({ ...request, id: ++latest.current } satisfies Request)
  }, [])

  return { analysis, error, busy, run }
}
