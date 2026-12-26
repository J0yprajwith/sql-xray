import type { AggFn, Value } from './ast.ts'

/** Running total for one aggregate over one group of rows. */
export class AggState {
  fn: AggFn
  count = 0
  value: Value = null
  seen: Set<Value> | null
  constructor(fn: AggFn, distinct = false) {
    this.fn = fn
    this.seen = distinct ? new Set() : null
  }
  add(v: Value) {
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
  }
  result(): Value {
    if (this.fn === 'COUNT') return this.count
    if (this.fn === 'AVG') return this.count ? (this.value as number) / this.count : null
    return this.value
  }
}
