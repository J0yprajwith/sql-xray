import type { AggFn, Value } from './ast.ts'

export interface AggOptions {
  distinct?: boolean
  /** For GROUP_CONCAT: what goes between the values. */
  separator?: string
  /** For GROUP_CONCAT: compares two lists of sort keys. Without it, the values themselves are sorted, so the plan can't change the answer. */
  order?: (a: Value[], b: Value[]) => number
  /** For GROUP_CONCAT in a window: keep the order the rows come in. */
  asTheyCome?: boolean
  /** For PERCENTILE: how far through the sorted values to look, from 0 to 1. */
  fraction?: number
}

/** Running total for one aggregate over one group of rows. */
export class AggState {
  fn: AggFn
  options: AggOptions
  count = 0
  value: Value = null
  seen: Set<Value> | null
  parts: { value: string; keys: Value[] }[] = []
  /** For MEDIAN and PERCENTILE, and for how far numbers are spread out. */
  numbers: number[] = []
  answer: Value | undefined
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
    this.answer = undefined
    const { fn } = this
    if (fn === 'SUM' || fn === 'AVG') this.value = ((this.value as number) ?? 0) + (v as number)
    else if (fn === 'MIN' && (this.value === null || v < this.value)) this.value = v
    else if (fn === 'MAX' && (this.value === null || v > this.value)) this.value = v
    else if (fn === 'GROUP_CONCAT') this.parts.push({ value: String(v), keys })
    else if (fn !== 'COUNT' && fn !== 'MIN' && fn !== 'MAX') this.numbers.push(v as number)
  }
  result(): Value {
    if (this.fn === 'COUNT') return this.count
    if (this.fn === 'AVG') return this.count ? (this.value as number) / this.count : null
    if (this.fn === 'GROUP_CONCAT') {
      const { order, asTheyCome, separator = ',' } = this.options
      // Numbers arrive as text here, and 10 belongs after 9.
      const numbers = this.parts.every((p) => p.value.trim() !== '' && Number.isFinite(Number(p.value)))
      const byValue = (a: { value: string }, b: { value: string }) => (numbers && Number(a.value) - Number(b.value)) || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0)
      const parts = asTheyCome ? this.parts : this.parts.toSorted((a, b) => order?.(a.keys, b.keys) || byValue(a, b))
      return parts.length ? parts.map((p) => p.value).join(separator) : null
    }
    if (this.numbers.length) return (this.answer ??= spread(this.fn, this.numbers.toSorted((a, b) => a - b), this.options.fraction))
    return this.value
  }
}

/** Works on sorted numbers, so the order the rows arrived in can't change the last digit. */
function spread(fn: AggFn, sorted: number[], fraction = 0.5): Value {
  const n = sorted.length
  if (fn === 'MEDIAN' || fn === 'PERCENTILE') {
    // Between two values, take a point in between.
    const at = (n - 1) * fraction
    const low = Math.floor(at)
    return low === at ? sorted[low] : sorted[low] + (sorted[low + 1] - sorted[low]) * (at - low)
  }
  const whole = fn === 'STDDEV_POP' || fn === 'VAR_POP'
  if (n < 2 && !whole) return null
  const mean = sorted.reduce((a, b) => a + b, 0) / n
  const variance = sorted.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (whole ? n : n - 1)
  return fn === 'STDDEV' || fn === 'STDDEV_POP' ? Math.sqrt(variance) : variance
}
