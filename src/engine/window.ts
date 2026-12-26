import type { AggFn, FrameEdge, Row, Value } from './ast.ts'
import { AggState } from './aggregate.ts'
import type { Compiled } from './expr.ts'
import type { WindowSpec } from './plan.ts'

export interface CompiledWindow {
  spec: WindowSpec
  args: Compiled[]
}

/** One partition, with its rows already in order. */
export interface Partition {
  rows: Row[]
  /** Whether row i sorts equal to the row before it. */
  tied: (i: number) => boolean
  /** The first ORDER BY value of row i, for RANGE frames that count in values. */
  key: (i: number) => Value
  desc: boolean
}

/**
 * Works out window functions for one partition. Returns one list of values per function.
 * `work` is told about every row that has to be looked at again.
 */
export function computeWindows({ rows, tied, key, desc }: Partition, windows: CompiledWindow[], work: (n: number) => void): Value[][] {
  const n = rows.length
  // Rows that tie in the ORDER BY are "peers". For each row: the first and last of its peers, and which group of peers it's in.
  const first = new Array<number>(n)
  const last = new Array<number>(n)
  const group = new Array<number>(n)
  const starts: number[] = []
  for (let i = 0; i < n; i++) {
    const same = i > 0 && tied(i)
    if (!same) starts.push(i)
    first[i] = starts.at(-1)!
    group[i] = starts.length - 1
  }
  for (let i = n - 1; i >= 0; i--) last[i] = i < n - 1 && first[i + 1] === first[i] ? last[i + 1] : i

  /** The first row for which `test` holds, given that it holds for every row after that too. */
  const search = (test: (i: number) => boolean) => {
    let [lo, hi] = [0, n]
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (test(mid)) hi = mid
      else lo = mid + 1
    }
    return lo
  }

  return windows.map(({ spec, args }) => {
    const { fn, frame } = spec
    const all = <T>(f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i))
    switch (fn) {
      case 'ROW_NUMBER': return all((i) => i + 1)
      case 'RANK': return all((i) => first[i] + 1)
      case 'DENSE_RANK': return all((i) => group[i] + 1)
      case 'PERCENT_RANK': return all((i) => (n > 1 ? first[i] / (n - 1) : 0))
      case 'CUME_DIST': return all((i) => (last[i] + 1) / n)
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

    /** Where one end of the frame falls for row i. `isStart` matters because the two ends treat ties differently. */
    const edge = (e: FrameEdge, i: number, isStart: boolean): number => {
      if (e.kind === 'unbounded') return e.offset < 0 ? 0 : n - 1
      const peer = isStart ? first[i] : last[i]
      if (frame.unit === 'rows') return i + e.offset
      if (e.kind === 'current') return peer
      if (frame.unit === 'groups') {
        const g = group[i] + e.offset
        return g < 0 ? (isStart ? 0 : -1) : g >= starts.length ? (isStart ? n : n - 1) : isStart ? starts[g] : last[starts[g]]
      }
      // RANGE with a number: rows whose value is within that distance. NULLs are only near other NULLs.
      const here = key(i)
      if (here === null) return peer
      const target = (here as number) + (desc ? -e.offset : e.offset)
      const nullsFirst = key(0) === null
      const reached = (j: number, orPast: boolean) => {
        const v = key(j)
        if (v === null) return !nullsFirst
        const distance = ((v as number) - target) * (desc ? -1 : 1)
        return orPast ? distance > 0 : distance >= 0
      }
      return isStart ? search((j) => reached(j, false)) : search((j) => reached(j, true)) - 1
    }
    const from = (i: number) => Math.max(0, edge(frame.start, i, true))
    const to = (i: number) => Math.min(n - 1, edge(frame.end, i, false))
    if (fn === 'FIRST_VALUE') return all((i) => (from(i) <= to(i) ? args[0](rows[from(i)]) : null))
    if (fn === 'LAST_VALUE') return all((i) => (from(i) <= to(i) ? args[0](rows[to(i)]) : null))
    if (fn === 'NTH_VALUE') {
      const skip = (args[1]([]) as number) - 1
      return all((i) => (from(i) + skip <= to(i) ? args[0](rows[from(i) + skip]) : null))
    }

    const value = args[0] ?? (() => 1)
    const start = () => new AggState(fn as AggFn, { asTheyCome: true, separator: args[1] ? String(args[1]([])) : undefined })
    if (frame.start.kind === 'unbounded') {
      // The frame only ever grows, so one running total serves every row.
      const state = start()
      let next = 0
      return all((i) => {
        for (const end = to(i); next <= end; next++) state.add(value(rows[next]))
        return state.result()
      })
    }
    return all((i) => {
      const state = start()
      const [lo, hi] = [from(i), to(i)]
      work(Math.max(0, hi - lo))
      for (let at = lo; at <= hi; at++) state.add(value(rows[at]))
      return state.result()
    })
  })
}
