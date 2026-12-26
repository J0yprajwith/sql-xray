import type { AggFn, Row, Value } from './ast.ts'
import { AggState } from './aggregate.ts'
import type { Compiled } from './expr.ts'
import type { WindowSpec } from './plan.ts'

export interface CompiledWindow {
  spec: WindowSpec
  args: Compiled[]
}

/**
 * Works out window functions for one partition, whose rows are already in order.
 * `tied(i)` says whether row i sorts equal to the row before it.
 * Returns one list of values per function. `work` is told about every row that has to be looked at again.
 */
export function computeWindows(rows: Row[], tied: (i: number) => boolean, windows: CompiledWindow[], work: (n: number) => void): Value[][] {
  const n = rows.length
  // Rows that tie in the ORDER BY are "peers". For each row: the first and last of its peers, and how many groups came before.
  const first = new Array<number>(n)
  const last = new Array<number>(n)
  const group = new Array<number>(n)
  for (let i = 0; i < n; i++) {
    const same = i > 0 && tied(i)
    first[i] = same ? first[i - 1] : i
    group[i] = i === 0 ? 0 : same ? group[i - 1] : group[i - 1] + 1
  }
  for (let i = n - 1; i >= 0; i--) last[i] = i < n - 1 && first[i + 1] === first[i] ? last[i + 1] : i

  return windows.map(({ spec, args }) => {
    const { fn, frame } = spec
    const all = <T>(f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i))
    switch (fn) {
      case 'ROW_NUMBER': return all((i) => i + 1)
      case 'RANK': return all((i) => first[i] + 1)
      case 'DENSE_RANK': return all((i) => group[i] + 1)
      case 'NTILE': {
        // The first (n mod buckets) buckets get one row more than the rest.
        const buckets = args[0]([]) as number
        const small = Math.floor(n / buckets)
        const large = n % buckets
        const inLarge = large * (small + 1)
        return all((i) => (i < inLarge ? Math.floor(i / (small + 1)) : large + Math.floor((i - inLarge) / small)) + 1)
      }
      case 'LAG': case 'LEAD': {
        const step = (args[1] ? (args[1]([]) as number) : 1) * (fn === 'LAG' ? -1 : 1)
        return all((i) => (rows[i + step] ? args[0](rows[i + step]) : args[2] ? args[2](rows[i]) : null))
      }
    }

    const edge = (e: typeof frame.start, i: number, peer: number[]) =>
      e.kind === 'unbounded' ? (e.offset < 0 ? 0 : n - 1) : e.kind === 'current' ? (frame.unit === 'range' ? peer[i] : i) : i + e.offset
    const from = (i: number) => Math.max(0, edge(frame.start, i, first))
    const to = (i: number) => Math.min(n - 1, edge(frame.end, i, last))
    if (fn === 'FIRST_VALUE') return all((i) => (from(i) <= to(i) ? args[0](rows[from(i)]) : null))
    if (fn === 'LAST_VALUE') return all((i) => (from(i) <= to(i) ? args[0](rows[to(i)]) : null))

    const value = args[0] ?? (() => 1)
    if (frame.start.kind === 'unbounded') {
      // The frame only ever grows, so one running total serves every row.
      const state = new AggState(fn as AggFn)
      let next = 0
      return all((i) => {
        for (const end = to(i); next <= end; next++) state.add(value(rows[next]))
        return state.result()
      })
    }
    return all((i) => {
      const state = new AggState(fn as AggFn)
      const [start, end] = [from(i), to(i)]
      work(Math.max(0, end - start))
      for (let at = start; at <= end; at++) state.add(value(rows[at]))
      return state.result()
    })
  })
}
