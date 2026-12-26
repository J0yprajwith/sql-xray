import type { Expr, Row, Value } from './ast.ts'
import type { Catalog, Table } from './catalog.ts'
import { compile } from './expr.ts'
import type { Compiled } from './expr.ts'
import { inputs, schema } from './plan.ts'
import type { AggSpec, Join, Lookup, Plan, SortKey } from './plan.ts'

/** What one operator did while the query ran. */
export interface NodeStats {
  /** Rows handed to the next operator. */
  rows: number
  /** Rows read, pairs compared, probes made: see README, "How work is counted". */
  work: number
}

export interface Execution {
  rows: Row[]
  /** Total work over all operators. */
  work: number
  /** Values handed between operators: rows × columns, summed over the plan. */
  moved: number
  stats: Map<number, NodeStats>
}

export class BudgetError extends Error {
  stats: Map<number, NodeStats>
  work: number
  constructor(work: number, stats: Map<number, NodeStats>) {
    super(`Stopped after ${work.toLocaleString('en-US')} row operations`)
    this.work = work
    this.stats = stats
  }
}

/** Gets one row. Returns false when no more rows are wanted. Rows are never changed after this call. */
type Sink = (row: Row) => boolean

/**
 * Push-based execution: each operator calls the next one with every row it produces, and a `false`
 * coming back stops everything upstream. That gives LIMIT an early exit without any extra code.
 */
export function execute(plan: Plan, catalog: Catalog, budget = Infinity): Execution {
  const stats = new Map<number, NodeStats>()
  const totals = { work: 0 }
  const rows: Row[] = []

  /** Counts work for one node and stops a query that has run too long. */
  const meter = (uid: number) => {
    const own: NodeStats = { rows: 0, work: 0 }
    stats.set(uid, own)
    return (n: number) => {
      own.work += n
      totals.work += n
      if (totals.work > budget) throw new BudgetError(totals.work, stats)
    }
  }

  const run = (p: Plan, sink: Sink): void => {
    const work = meter(p.uid)
    const own = stats.get(p.uid)!
    const emit: Sink = (row) => {
      own.rows++
      return sink(row)
    }

    switch (p.op) {
      case 'empty': return

      case 'scan': {
        const read = reader(p, tableOf(catalog, p.table))
        for (const row of read.rows) {
          work(1)
          if (read.matches(row) && !emit(read.project(row))) return
        }
        return
      }

      case 'indexScan': {
        const read = reader(p, tableOf(catalog, p.table))
        const tree = catalog.findIndex(p.table, p.column)!.tree
        const bound = (b: typeof p.lo) => (b ? compile(b.value, new Map())([]) : undefined)
        const lo = bound(p.lo)
        const hi = bound(p.hi)
        if (lo === null || hi === null) return // nothing compares equal to NULL
        const depth = tree.scan({ lo, hi, loOpen: p.lo?.open, hiOpen: p.hi?.open }, (id) => {
          work(1)
          const row = read.rows[id]
          return read.matches(row) ? emit(read.project(row)) : true
        })
        work(depth)
        return
      }

      case 'lookup': throw new Error('A lookup only runs inside an index join')

      case 'filter': {
        const pred = compile(p.pred, slotsOf(p.input))
        return run(p.input, (row) => {
          work(1)
          return pred(row) ? emit(row) : true
        })
      }

      case 'project': {
        const slots = slotsOf(p.input)
        const items = p.items.map((i) => compile(i.expr, slots))
        return run(p.input, (row) => emit(items.map((f) => f(row))))
      }

      case 'join':
        if (p.algo === 'hash') return hashJoin(p, emit, work)
        if (p.algo === 'index') return indexJoin(p, emit, work)
        return nestedLoopJoin(p, emit, work)

      case 'aggregate': {
        const slots = slotsOf(p.input)
        const keys = p.keys.map((k) => compile(k.expr, slots))
        const args = p.aggs.map((a) => (a.arg ? compile(a.arg, slots) : null))
        const groups = new Map<Value, { key: Value[]; states: AggState[] }>()
        const start = () => p.aggs.map((a) => new AggState(a))
        run(p.input, (row) => {
          work(1)
          const key = keys.map((f) => f(row))
          const hash = hashKey(key)
          let group = groups.get(hash)
          if (!group) groups.set(hash, (group = { key, states: start() }))
          group.states.forEach((s, i) => s.add(args[i] ? args[i](row) : 1))
          return true
        })
        // Without GROUP BY there is always exactly one group, even over zero rows.
        if (!p.keys.length && !groups.size) groups.set(null, { key: [], states: start() })
        for (const g of groups.values()) if (!emit([...g.key, ...g.states.map((s) => s.result())])) return
        return
      }

      case 'distinct': {
        const seen = new Set<Value>()
        return run(p.input, (row) => {
          work(1)
          const hash = hashKey(row)
          if (seen.has(hash)) return true
          seen.add(hash)
          return emit(row)
        })
      }

      case 'sort': {
        const { decorate, compare } = sorter(p.keys, slotsOf(p.input))
        const all: Sortable[] = []
        run(p.input, (row) => (all.push(decorate(row, all.length)), true))
        let comparisons = 0
        const sorted = mergeSort(all, (a, b) => (comparisons++, compare(a, b)))
        work(comparisons)
        for (const s of sorted) if (!emit(s.row)) return
        return
      }

      case 'topN': {
        const keep = p.limit + p.offset
        if (!p.limit) return
        const { decorate, compare } = sorter(p.keys, slotsOf(p.input))
        let seen = 0
        let comparisons = 0
        const heap = new WorstFirstHeap((a, b) => (comparisons++, compare(a, b)))
        run(p.input, (row) => {
          comparisons = 0
          heap.offer(decorate(row, seen++), keep)
          work(comparisons)
          return true
        })
        comparisons = 0
        const best = heap.sorted()
        work(comparisons)
        for (const s of best.slice(p.offset)) if (!emit(s.row)) return
        return
      }

      case 'limit': {
        if (!p.limit) return
        let skipped = 0
        return run(p.input, (row) => {
          if (skipped < p.offset) return skipped++, true
          return emit(row) && own.rows < p.limit
        })
      }
    }
  }

  const collect = (p: Plan) => {
    const out: Row[] = []
    run(p, (row) => (out.push(row), true))
    return out
  }

  const nestedLoopJoin = (p: Join, emit: Sink, work: (n: number) => void) => {
    const inner = collect(p.right)
    const width = schema(p.left).length
    const padding: Row = schema(p.right).map(() => null)
    const on = p.on && compile(p.on, slotsOf(p.left, p.right))
    // One buffer is reused for every pair, so only the pairs that match cost an allocation.
    const pair: Value[] = new Array(width + padding.length)
    run(p.left, (left) => {
      for (let i = 0; i < width; i++) pair[i] = left[i]
      let matched = false
      for (const right of inner) {
        work(1)
        for (let i = 0; i < right.length; i++) pair[width + i] = right[i]
        if (on && !on(pair)) continue
        matched = true
        if (!emit(pair.slice())) return false
      }
      return matched || p.type === 'inner' || emit([...left, ...padding])
    })
  }

  const hashJoin = (p: Join, emit: Sink, work: (n: number) => void) => {
    const buildKeys = p.keys.map((k) => compile(k.right, slotsOf(p.right)))
    const probeKeys = p.keys.map((k) => compile(k.left, slotsOf(p.left)))
    const residual = p.residual && compile(p.residual, slotsOf(p.left, p.right))
    const padding: Row = schema(p.right).map(() => null)
    const keyOf = (fns: Compiled[], row: Row) => {
      const key = fns.map((f) => f(row))
      return key.includes(null) ? null : hashKey(key)
    }
    const buckets = new Map<Value, Row[]>()
    run(p.right, (row) => {
      work(1)
      const key = keyOf(buildKeys, row)
      if (key === null) return true // NULL never equals anything
      const bucket = buckets.get(key)
      if (bucket) bucket.push(row)
      else buckets.set(key, [row])
      return true
    })
    run(p.left, (left) => {
      work(1)
      const key = keyOf(probeKeys, left)
      let matched = false
      for (const right of (key !== null && buckets.get(key)) || []) {
        work(1)
        const row = [...left, ...right]
        if (residual && !residual(row)) continue
        matched = true
        if (!emit(row)) return false
      }
      return matched || p.type === 'inner' || emit([...left, ...padding])
    })
  }

  const indexJoin = (p: Join, emit: Sink, work: (n: number) => void) => {
    const inner = p.right as Lookup
    const innerWork = meter(inner.uid)
    const innerStats = stats.get(inner.uid)!
    const read = reader(inner, tableOf(catalog, inner.table))
    const tree = catalog.findIndex(inner.table, inner.column)!.tree
    const keyOf = compile(inner.key, slotsOf(p.left))
    const residual = p.residual && compile(p.residual, slotsOf(p.left, p.right))
    const padding: Row = inner.cols.map(() => null)
    run(p.left, (left) => {
      work(1)
      const key = keyOf(left)
      let matched = false
      let stopped = false
      if (key !== null) {
        const depth = tree.scan({ lo: key, hi: key }, (id) => {
          innerWork(1)
          const found = read.rows[id]
          if (!read.matches(found)) return true
          innerStats.rows++
          const row = [...left, ...read.project(found)]
          if (residual && !residual(row)) return true
          matched = true
          stopped = !emit(row)
          return !stopped
        })
        innerWork(depth)
      }
      if (stopped) return false
      return matched || p.type === 'inner' || emit([...left, ...padding])
    })
  }

  run(plan, (row) => (rows.push(row), true))

  let moved = 0
  const count = (p: Plan) => {
    moved += (stats.get(p.uid)?.rows ?? 0) * schema(p).length
    inputs(p).forEach(count)
  }
  count(plan)
  return { rows, work: totals.work, moved, stats }
}

function tableOf(catalog: Catalog, name: string): Table {
  return catalog.tables.get(name)!
}

function slotsOf(...plans: Plan[]) {
  return new Map(plans.flatMap(schema).map((id, i) => [id, i]))
}

/** Filters and trims stored rows for a scan. */
function reader(p: { alias: string; cols: string[]; filter: Expr | null }, table: Table) {
  const slots = new Map(table.columns.map((c, i) => [`${p.alias}.${c.name}`, i]))
  const pred = p.filter ? compile(p.filter, slots) : null
  const picks = p.cols.map((id) => slots.get(id)!)
  const everything = picks.length === table.columns.length && picks.every((at, i) => at === i)
  return {
    rows: table.rows,
    matches: (row: Row) => !pred || !!pred(row),
    project: (row: Row): Row => (everything ? row : picks.map((i) => row[i])),
  }
}

/** One value that is equal exactly when every part of the key is equal. */
function hashKey(key: Row): Value {
  if (key.length === 1) return key[0]
  let out = ''
  for (const v of key) out += v === null ? 'n;' : typeof v === 'number' ? `${v};` : `${v.length}:${v};`
  return out
}

class AggState {
  spec: AggSpec
  count = 0
  value: Value = null
  seen: Set<Value> | null
  constructor(spec: AggSpec) {
    this.spec = spec
    this.seen = spec.distinct ? new Set() : null
  }
  add(v: Value) {
    if (v === null) return // aggregates skip NULLs
    if (this.seen) {
      if (this.seen.has(v)) return
      this.seen.add(v)
    }
    this.count++
    const { fn } = this.spec
    if (fn === 'SUM' || fn === 'AVG') this.value = ((this.value as number) ?? 0) + (v as number)
    else if (fn === 'MIN' && (this.value === null || v < this.value)) this.value = v
    else if (fn === 'MAX' && (this.value === null || v > this.value)) this.value = v
  }
  result(): Value {
    if (this.spec.fn === 'COUNT') return this.count
    if (this.spec.fn === 'AVG') return this.count ? (this.value as number) / this.count : null
    return this.value
  }
}

interface Sortable {
  keys: Value[]
  row: Row
  /** Arrival order. It breaks ties, so Sort and TopN always agree. */
  at: number
}

function sorter(keys: SortKey[], slots: Map<string, number>) {
  const fns = keys.map((k) => compile(k.expr, slots))
  const signs = keys.map((k) => (k.desc ? -1 : 1))
  return {
    decorate: (row: Row, at: number): Sortable => ({ keys: fns.map((f) => f(row)), row, at }),
    compare: (a: Sortable, b: Sortable) => {
      for (let i = 0; i < signs.length; i++) {
        const order = compareValues(a.keys[i], b.keys[i])
        if (order) return order * signs[i]
      }
      return a.at - b.at
    },
  }
}

/** NULL sorts before everything, as in SQLite. */
export function compareValues(a: Value, b: Value) {
  if (a === b) return 0
  if (a === null) return -1
  if (b === null) return 1
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * A plain merge sort. Array.sort would do the job, but how many comparisons it makes is up to the
 * JavaScript engine, and here the comparisons are what gets measured.
 */
export function mergeSort<T>(items: T[], compare: (a: T, b: T) => number): T[] {
  let from = items.slice()
  let to: T[] = new Array(items.length)
  for (let size = 1; size < items.length; size *= 2) {
    for (let start = 0; start < items.length; start += 2 * size) {
      const mid = Math.min(start + size, items.length)
      const end = Math.min(start + 2 * size, items.length)
      let [a, b] = [start, mid]
      for (let i = start; i < end; i++) to[i] = a < mid && (b >= end || compare(from[a], from[b]) <= 0) ? from[a++] : from[b++]
    }
    ;[from, to] = [to, from]
  }
  return from
}

/** Keeps the best N rows seen so far, with the worst of them on top, ready to be replaced. */
class WorstFirstHeap {
  items: Sortable[] = []
  compare: (a: Sortable, b: Sortable) => number
  constructor(compare: (a: Sortable, b: Sortable) => number) {
    this.compare = compare
  }

  offer(item: Sortable, capacity: number) {
    const h = this.items
    if (h.length < capacity) {
      h.push(item)
      let i = h.length - 1
      while (i > 0) {
        const parent = (i - 1) >> 1
        if (this.compare(h[i], h[parent]) <= 0) break
        ;[h[i], h[parent]] = [h[parent], h[i]]
        i = parent
      }
    } else if (this.compare(item, h[0]) < 0) {
      h[0] = item
      this.sink()
    }
  }

  private sink() {
    const h = this.items
    let i = 0
    for (;;) {
      let worst = i
      for (const child of [2 * i + 1, 2 * i + 2]) {
        if (child < h.length && this.compare(h[child], h[worst]) > 0) worst = child
      }
      if (worst === i) return
      ;[h[i], h[worst]] = [h[worst], h[i]]
      i = worst
    }
  }

  sorted() {
    return mergeSort(this.items, this.compare)
  }
}
