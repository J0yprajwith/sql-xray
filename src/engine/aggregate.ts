import type { AggFn, Value } from './ast.ts'

export interface AggOptions {
  distinct?: boolean
  /** For GROUP_CONCAT: what goes between the values. */
  separator?: string
  /** For GROUP_CONCAT: compares two lists of sort keys. Without it, the values themselves are sorted, so the plan can't change the answer. */
  order?: (a: Value[], b: Value[]) => number
  /** For GROUP_CONCAT in a window: keep the order the rows come in. */
  asTheyCome?: boolean
}

/** Running total for one aggregate over one group of rows. */
export class AggState {
  fn: AggFn
  options: AggOptions
  count = 0
  value: Value = null
  seen: Set<Value> | null
  parts: { value: string; keys: Value[] }[] = []
  constructor(fn: AggFn, options: AggOptions = {}) {
    this.fn = fn
    this.options = options
    this.seen = options.distinct ? new Set() : null
  }
  add(v: Value, keys: Value[] = []) {
    if (v === null) return // aggregates skip NULLs
    if (this.seen) {
      if (this.seen.has(v)) return
      this.seen.add(v)
    }
    this.count++
    const { fn } = this
    if (fn === 'SUM' || fn === 'AVG') this.value = ((this.value as number) ?? 0) + (v as number)
    else if (fn === 'MIN' && (this.value === null || v < this.value)) this.value = v
    else if (fn === 'MAX' && (this.value === null || v > this.value)) this.value = v
    else if (fn === 'GROUP_CONCAT') this.parts.push({ value: String(v), keys })
  }
  result(): Value {
    if (this.fn === 'COUNT') return this.count
    if (this.fn === 'AVG') return this.count ? (this.value as number) / this.count : null
    if (this.fn === 'GROUP_CONCAT') {
      const { order, asTheyCome, separator = ',' } = this.options
      const byValue = (a: { value: string }, b: { value: string }) => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0)
      const parts = asTheyCome ? this.parts : this.parts.toSorted((a, b) => order?.(a.keys, b.keys) || byValue(a, b))
      return parts.length ? parts.map((p) => p.value).join(separator) : null
    }
    return this.value
  }
}
