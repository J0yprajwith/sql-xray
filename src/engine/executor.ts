import { AggState } from './aggregate.ts'
import type { Expr, Row, Value } from './ast.ts'
import type { Catalog, Change, Table } from './catalog.ts'
import { columnsOf, compile, joinAnd, splitAnd } from './expr.ts'
import type { Compiled, Params } from './expr.ts'
import { inputs, schema } from './plan.ts'
import type { Apply, IndexRange, Join, Lookup, Plan, Recursive, SortKey, SubPlan, Write } from './plan.ts'
import { computeWindows } from './window.ts'

/** What one operator did while the query ran. */
export interface NodeStats {
  /** Rows handed to the next operator. */
  rows: number
  /** Rows read, pairs compared, probes made: see README, "How work is counted". */
  work: number
}

export interface Execution {
  rows: Row[]
  /** How many rows the answer has, even if not all of them were kept. */
  total: number
  /** Total work over all operators. */
  work: number
  /** Values handed between operators: rows × columns, summed over the plan. */
  moved: number
  stats: Map<number, NodeStats>
  /** What an INSERT, UPDATE or DELETE wants to do. The tables themselves are untouched. */
  change: Change | null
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
type Work = (n: number) => void
type Compile = (e: Expr, slots: Map<string, number>) => Compiled

/**
 * Push-based execution: each operator calls the next one with every row it produces, and a `false`
 * coming back stops everything upstream. That gives LIMIT an early exit without any extra code.
 * `keep` is how many rows of the answer to hold on to. All of them are still counted. `until` is a time on the clock to stop at.
 */
export function execute(plan: Plan, catalog: Catalog, budget = Infinity, keep = Infinity, until = Infinity): Execution {
  const stats = new Map<number, NodeStats>()
  const totals = { work: 0 }
  let calls = 0
  const rows: Row[] = []
  const params: Params = new Map()
  /** The newest rows of each recursive query that is running. */
  const working = new Map<string, Row[]>()
  let change: Change | null = null
  const code: Compile = (e, slots) => compile(e, slots, params)

  /** Counts work for one node and stops a query that has run too long. A node inside a subquery adds up all its runs. */
  const meter = (uid: number): Work => {
    const own = stats.get(uid) ?? { rows: 0, work: 0 }
    stats.set(uid, own)
    return (n: number) => {
      own.work += n
      totals.work += n
      if (totals.work > budget || (++calls % 4096 === 0 && performance.now() > until)) throw new BudgetError(totals.work, stats)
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
      case 'single': return void emit([])

      case 'scan': {
        const read = reader(p, tableOf(catalog, p.table), code)
        for (let id = 0; id < read.rows.length; id++) {
          const row = read.rows[id]
          if (!row) continue // deleted
          work(1)
          if (read.matches(row) && !emit(read.project(row, id))) return
        }
        return
      }

      case 'indexScan': {
        const read = reader(p, tableOf(catalog, p.table), code)
        let open = true
        const visit = (id: number) => {
          work(1)
          const row = read.rows[id]!
          return (open = read.matches(row) ? emit(read.project(row, id)) : true)
        }
        readRange(p.table, p, p.reverse, visit, work, () => open)
        return
      }

      case 'indexUnion': {
        const read = reader(p, tableOf(catalog, p.table), code)
        const seen = new Set<number>()
        let open = true
        for (const range of p.ranges) {
          if (!open) return
          readRange(p.table, range, false, (id) => {
            work(1)
            if (seen.has(id)) return true
            seen.add(id)
            const row = read.rows[id]!
            return (open = read.matches(row) ? emit(read.project(row, id)) : true)
          }, work, () => open)
        }
        return
      }

      case 'values': {
        for (const row of p.rows) if (!emit(row.map((e) => code(e, new Map())([])))) return
        return
      }

      case 'working': {
        for (const row of working.get(p.key)!) {
          work(1)
          if (!emit(row)) return
        }
        return
      }

      case 'recursive': return recursive(p, emit, work)
      case 'write': return write(p, own, work)

      case 'lookup': throw new Error('A lookup only runs inside an index join')

      case 'filter': {
        const pred = code(p.pred, slotsOf(p.input))
        return run(p.input, (row) => {
          work(1)
          return pred(row) ? emit(row) : true
        })
      }

      case 'project': {
        const slots = slotsOf(p.input)
        const items = p.items.map((i) => code(i.expr, slots))
        return run(p.input, (row) => emit(items.map((f) => f(row))))
      }

      case 'apply': return apply(p, emit, work)

      case 'append': {
        let open = true
        run(p.left, (row) => (open = emit(row)))
        if (open) run(p.right, emit)
        return
      }

      case 'setOp': {
        const other = new Set<Value>()
        run(p.right, (row) => (work(1), other.add(hashKey(row)), true))
        const seen = new Set<Value>()
        const wanted = p.type === 'intersect'
        return run(p.left, (row) => {
          work(1)
          const hash = hashKey(row)
          if (other.has(hash) !== wanted || seen.has(hash)) return true
          seen.add(hash)
          return emit(row)
        })
      }

      case 'window': {
        const slots = slotsOf(p.input)
        const partition = sorter(p.partition.map((expr) => ({ expr, desc: false })), slots, code)
        const order = sorter(p.order, slots, code)
        const windows = p.fns.map((spec) => ({ spec, args: spec.args.map((a) => code(a, slots)) }))
        const all: { group: Sortable; place: Sortable }[] = []
        run(p.input, (row) => {
          work(1)
          all.push({ group: partition.decorate(row, 0), place: order.decorate(row, 0) })
          return true
        })
        let comparisons = 0
        const sorted = mergeSort(all, (a, b) => (comparisons++, partition.compare(a.group, b.group) || order.compare(a.place, b.place)))
        work(comparisons)
        for (let start = 0; start < sorted.length; ) {
          let end = start + 1
          while (end < sorted.length && partition.compare(sorted[start].group, sorted[end].group) === 0) end++
          const group = sorted.slice(start, end)
          const values = computeWindows({
            rows: group.map((s) => s.place.row),
            tied: (i) => order.compare(group[i - 1].place, group[i].place) === 0,
            key: (i) => group[i].place.keys[0],
            desc: !!p.order[0]?.desc,
          }, windows, work)
          for (let i = 0; i < group.length; i++) if (!emit([...group[i].place.row, ...values.map((v) => v[i])])) return
          start = end
        }
        return
      }

      case 'join':
        if (p.algo === 'hash') return hashJoin(p, emit, work)
        if (p.algo === 'index') return indexJoin(p, emit, work)
        return nestedLoopJoin(p, emit, work)

      case 'aggregate': {
        const slots = slotsOf(p.input)
        const keys = p.keys.map((k) => code(k.expr, slots))
        const args = p.aggs.map((a) => (a.arg ? code(a.arg, slots) : null))
        const sorts = p.aggs.map((a) => (a.order?.length ? sorter(a.order, slots, code) : null))
        const groups = new Map<Value, { key: Value[]; states: AggState[] }>()
        const start = () => p.aggs.map((a, i) => new AggState(a.fn, { distinct: a.distinct, separator: a.separator, fraction: a.fraction, order: sorts[i]?.compareKeys }))
        run(p.input, (row) => {
          work(1)
          const key = keys.map((f) => f(row))
          const hash = hashKey(key)
          let group = groups.get(hash)
          if (!group) groups.set(hash, (group = { key, states: start() }))
          group.states.forEach((s, i) => s.add(args[i] ? args[i](row) : 1, sorts[i]?.decorate(row, 0).keys))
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
        const { decorate, compare } = sorter(p.keys, slotsOf(p.input), code)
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
        const { decorate, compare } = sorter(p.keys, slotsOf(p.input), code)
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
        let sent = 0
        return run(p.input, (row) => {
          if (skipped < p.offset) return skipped++, true
          return emit(row) && ++sent < p.limit
        })
      }
    }
  }

  const collect = (p: Plan) => {
    const out: Row[] = []
    run(p, (row) => (out.push(row), true))
    return out
  }

  /** Read the rows an index has for a range, or for a list of values. */
  const readRange = (table: string, range: IndexRange, reverse: boolean, visit: (id: number) => boolean, work: Work, open: () => boolean) => {
    const { tree } = catalog.findIndex(table, range.column)!
    const constant = (e: Expr) => code(e, new Map())([])
    const scan = (reverse ? tree.scanBack : tree.scan).bind(tree)
    if (range.points) {
      const values = [...new Set(range.points.map(constant))].filter((v) => v !== null).sort((a, b) => compareValues(a, b) * (reverse ? -1 : 1))
      for (const v of values) if (open()) work(scan({ lo: v, hi: v }, visit))
      return
    }
    const lo = range.lo && constant(range.lo.value)
    const hi = range.hi && constant(range.hi.value)
    if (lo === null || hi === null) return // nothing compares equal to NULL
    work(scan({ lo, hi, loOpen: range.lo?.open, hiOpen: range.hi?.open }, visit))
  }

  const recursive = (p: Recursive, emit: Sink, work: Work) => {
    const seen = p.distinct ? new Set<Value>() : null
    let next: Row[] = []
    let open = true
    const take: Sink = (row) => {
      work(1)
      if (seen) {
        const hash = hashKey(row)
        if (seen.has(hash)) return true
        seen.add(hash)
      }
      next.push(row)
      return (open = emit(row))
    }
    run(p.base, take)
    while (open && next.length) {
      working.set(p.key, next)
      next = []
      run(p.step, take)
    }
  }

  /** Collects the change and counts what carrying it out will cost, without touching the table. */
  const write = (p: Write, own: NodeStats, work: Work) => {
    const table = tableOf(catalog, p.table)
    const position = (column: string) => table.columns.findIndex((c) => c.name === column)
    const indexes = catalog.indexes.filter((i) => i.table === p.table).map((i) => ({ height: i.tree.height, at: position(i.column) }))
    const targets = p.columns.map(position)
    const changed: Row[] = []
    run(p.input, (row) => {
      changed.push(row)
      own.rows++
      work(1)
      for (const { height, at } of indexes) {
        // Every entry that comes or goes costs a walk down the tree and a write.
        const old = p.type === 'insert' ? null : table.rows[row[0] as number]![at]
        const set = targets.indexOf(at)
        const next = p.type === 'delete' ? null : p.type === 'insert' ? row[at] : set < 0 ? old : row[set + 1]
        if (old !== next) work(((old === null ? 0 : 1) + (next === null ? 0 : 1)) * (height + 1))
      }
      return true
    })
    change = { type: p.type, table: p.table, columns: p.columns, rows: changed }
  }

  /** Run a subquery for each row, or once if it doesn't depend on the row. */
  const apply = (p: Apply, emit: Sink, work: Work) => {
    const answer = asker(p, slotsOf(p.input), p.once, work)
    run(p.input, (row) => {
      work(1)
      return emit([...row, answer(row)])
    })
  }

  /** Prepares a subquery, and returns a function that answers it for one row. */
  const asker = (p: SubPlan, slots: Map<string, number>, once: boolean, work: Work): ((row: Row) => Value) => {
    const outer = p.outer.map(({ id, expr }) => {
      const box = { value: null as Value }
      params.set(id, box)
      return { box, read: code(expr, slots) }
    })
    const arg = p.arg ? code(p.arg, slots) : () => null

    let answer = (v: Value): Value => {
      let result: Value = p.mode === 'scalar' ? null : 0
      run(p.sub, (row) => {
        if (p.mode === 'scalar') return (result = row[0]), false
        if (p.mode === 'exists') return (result = 1), false
        work(1)
        if (v === null || row[0] === null) return (result = null), v !== null // unknown so far, but a match would still settle it
        if (row[0] !== v) return true
        return (result = 1), false
      })
      return result
    }
    if (once && p.mode === 'in') {
      let found: Set<Value> | null = null
      answer = (v) => {
        found ??= new Set(collect(p.sub).map((row) => (work(1), row[0])))
        if (!found.size) return 0
        return v === null ? null : found.has(v) ? 1 : found.has(null) ? null : 0
      }
    } else if (once) {
      const ask = answer
      let known: { value: Value } | null = null
      answer = (v) => (known ??= { value: ask(v) }).value
    }

    return (row) => {
      for (const { box, read } of outer) box.value = read(row)
      return answer(arg(row))
    }
  }

  /** A join condition as a test. Parts that need a subquery are left for last, so it only runs for pairs that pass the rest. */
  const pairTest = (p: Join, condition: Expr | null, work: Work): ((pair: Row) => boolean) | null => {
    if (!condition) return null
    const slots = slotsOf(p.left, p.right)
    const pair = p.pair ?? []
    const ids = new Set(pair.map((s) => s.id))
    const nested = (e: Expr) => [...columnsOf(e)].some((c) => ids.has(c))
    const plain = joinAnd(splitAnd(condition).filter((c) => !nested(c)))
    const first = plain && code(plain, slots)
    if (!pair.length) return (row) => !!first!(row)
    const asks = pair.map((s) => {
      const ask = asker(s, new Map(slots), false, work)
      slots.set(s.id, slots.size)
      return ask
    })
    const last = joinAnd(splitAnd(condition).filter(nested))
    const second = last && code(last, slots)
    return (row) => {
      if (first && !first(row)) return false
      if (!second) return true
      const full = [...row]
      for (const ask of asks) full.push(ask(full))
      return !!second(full)
    }
  }

  /**
   * What the three join algorithms share: given a left row, `matched` is called for each partner, and says whether
   * to look for more. `finish` is called when there are no more.
   */
  const joinOutput = (p: Join, emit: Sink) => {
    const padding: Row = schema(p.right).map(() => null)
    let any = false
    return {
      begin: () => void (any = false),
      /** Returns [keep looking for partners, keep going at all]. */
      matched: (left: Row, pair: () => Row): [boolean, boolean] => {
        any = true
        if (p.type === 'anti') return [false, true]
        const open = emit(p.type === 'semi' ? left : pair())
        return [open && p.type !== 'semi', open]
      },
      finish: (left: Row): boolean => {
        if (any || p.type === 'inner' || p.type === 'semi') return true
        return emit(p.type === 'anti' ? left : [...left, ...padding])
      },
    }
  }

  const nestedLoopJoin = (p: Join, emit: Sink, work: Work) => {
    const inner = collect(p.right)
    const width = schema(p.left).length
    const on = pairTest(p, p.on, work)
    const used = p.type === 'full' ? new Set<Row>() : null
    const out = joinOutput(p, emit)
    // One buffer is reused for every pair, so only the pairs that match cost an allocation.
    const pair: Value[] = new Array(width + schema(p.right).length)
    let open = true
    run(p.left, (left) => {
      out.begin()
      for (let i = 0; i < width; i++) pair[i] = left[i]
      for (const right of inner) {
        work(1)
        for (let i = 0; i < right.length; i++) pair[width + i] = right[i]
        if (on && !on(pair)) continue
        used?.add(right)
        let more: boolean
        ;[more, open] = out.matched(left, () => pair.slice())
        if (!open) return false
        if (!more) break
      }
      return (open = out.finish(left))
    })
    if (open && used) emitUnused(inner, used, width, emit)
  }

  const hashJoin = (p: Join, emit: Sink, work: Work) => {
    const buildKeys = p.keys.map((k) => code(k.right, slotsOf(p.right)))
    const probeKeys = p.keys.map((k) => code(k.left, slotsOf(p.left)))
    const residual = pairTest(p, p.residual, work)
    const used = p.type === 'full' ? new Set<Row>() : null
    const inner: Row[] = [] // every right row, but only a full join has to remember them
    const out = joinOutput(p, emit)
    const keyOf = (fns: Compiled[], row: Row) => {
      const key = fns.map((f) => f(row))
      return key.includes(null) ? null : hashKey(key)
    }
    const buckets = new Map<Value, Row[]>()
    run(p.right, (row) => {
      work(1)
      if (used) inner.push(row)
      const key = keyOf(buildKeys, row)
      if (key === null) return true // NULL never equals anything
      const bucket = buckets.get(key)
      if (bucket) bucket.push(row)
      else buckets.set(key, [row])
      return true
    })
    let open = true
    run(p.left, (left) => {
      work(1)
      out.begin()
      const key = keyOf(probeKeys, left)
      for (const right of (key !== null && buckets.get(key)) || []) {
        work(1)
        const row = [...left, ...right]
        if (residual && !residual(row)) continue
        used?.add(right)
        let more: boolean
        ;[more, open] = out.matched(left, () => row)
        if (!open) return false
        if (!more) break
      }
      return (open = out.finish(left))
    })
    if (open && used) emitUnused(inner, used, schema(p.left).length, emit)
  }

  const indexJoin = (p: Join, emit: Sink, work: Work) => {
    const inner = p.right as Lookup
    const innerWork = meter(inner.uid)
    const innerStats = stats.get(inner.uid)!
    const read = reader(inner, tableOf(catalog, inner.table), code)
    const tree = catalog.findIndex(inner.table, inner.column)!.tree
    const keyOf = code(inner.key, slotsOf(p.left))
    const residual = pairTest(p, p.residual, work)
    const out = joinOutput(p, emit)
    run(p.left, (left) => {
      work(1)
      out.begin()
      const key = keyOf(left)
      let open = true
      if (key !== null) {
        const depth = tree.scan({ lo: key, hi: key }, (id) => {
          innerWork(1)
          const found = read.rows[id]!
          if (!read.matches(found)) return true
          innerStats.rows++
          const row = [...left, ...read.project(found, id)]
          if (residual && !residual(row)) return true
          let more: boolean
          ;[more, open] = out.matched(left, () => row)
          return more
        })
        innerWork(depth)
      }
      return open && out.finish(left)
    })
  }

  let total = 0
  run(plan, (row) => {
    if (total++ < keep) rows.push(row)
    return true
  })

  let moved = 0
  const count = (p: Plan) => {
    moved += (stats.get(p.uid)?.rows ?? 0) * schema(p).length
    inputs(p).forEach(count)
  }
  count(plan)
  return { rows, total, work: totals.work, moved, stats, change }
}

function tableOf(catalog: Catalog, name: string): Table {
  return catalog.tables.get(name)!
}

function slotsOf(...plans: Plan[]) {
  return new Map(plans.flatMap(schema).map((id, i) => [id, i]))
}

/** The last part of a FULL JOIN: right rows that never found a partner. */
function emitUnused(inner: Row[], used: Set<Row>, width: number, emit: Sink) {
  const padding: Row = new Array(width).fill(null)
  for (const right of inner) if (!used.has(right) && !emit([...padding, ...right])) return
}

/** Filters and trims stored rows for a scan. */
function reader(p: { alias: string; cols: string[]; filter: Expr | null }, table: Table, code: Compile) {
  const slots = new Map(table.columns.map((c, i) => [`${p.alias}.${c.name}`, i]))
  const pred = p.filter ? code(p.filter, slots) : null
  const picks = p.cols.map((id) => slots.get(id) ?? -1) // -1 stands for the row number
  const everything = picks.length === table.columns.length && picks.every((at, i) => at === i)
  return {
    rows: table.rows,
    matches: (row: Row) => !pred || !!pred(row),
    project: (row: Row, id: number): Row => (everything ? row : picks.map((i) => (i < 0 ? id : row[i]))),
  }
}

/** One value that is equal exactly when every part of the key is equal. */
function hashKey(key: Row): Value {
  if (key.length === 1) return key[0]
  let out = ''
  for (const v of key) out += v === null ? 'n;' : typeof v === 'number' ? `${v};` : `${v.length}:${v};`
  return out
}

interface Sortable {
  keys: Value[]
  row: Row
  /** Arrival order. It breaks ties, so Sort and TopN always agree. */
  at: number
}

function sorter(keys: SortKey[], slots: Map<string, number>, code: Compile) {
  const fns = keys.map((k) => code(k.expr, slots))
  const signs = keys.map((k) => (k.desc ? -1 : 1))
  const compareKeys = (a: Value[], b: Value[]) => {
    for (let i = 0; i < signs.length; i++) {
      const { nulls } = keys[i]
      if (nulls && (a[i] === null) !== (b[i] === null)) return (a[i] === null) === (nulls === 'first') ? -1 : 1
      const order = compareValues(a[i], b[i])
      if (order) return order * signs[i]
    }
    return 0
  }
  return {
    decorate: (row: Row, at: number): Sortable => ({ keys: fns.map((f) => f(row)), row, at }),
    compareKeys,
    compare: (a: Sortable, b: Sortable) => compareKeys(a.keys, b.keys) || a.at - b.at,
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
