/** Runs the engine off the main thread, so a slow plan never freezes the page. */
import { tiffin } from '../data/tiffin.ts'
import { SqlError, analyze } from '../engine/index.ts'
import type { Reply, Request } from './protocol.ts'

const base = tiffin()

addEventListener('message', (event: MessageEvent<Request>) => {
  const { id, sql, indexes, disabled } = event.data
  let reply: Reply
  try {
    const analysis = analyze(sql, base.withIndexes(indexes), { disabled: new Set(disabled), budget: 25_000_000 })
    reply = { id, ok: true, analysis }
  } catch (error) {
    const known = error instanceof SqlError
    if (!known) console.error(error)
    reply = { id, ok: false, message: known ? error.message : `Something went wrong inside the engine: ${(error as Error).message}`, pos: known ? error.pos : null }
  }
  postMessage(reply)
})
