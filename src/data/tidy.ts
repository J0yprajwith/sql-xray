import type { StoredType, Value } from '../engine/ast.ts'
import { monthNamed } from '../engine/dates.ts'

/** What people put in a cell that has no number or date. */
const NOTHING = /^(n\/?a|#n\/a|nan|null|none|nil|\\n|-+|–|—|\?)$/i
/** A leading zero means it's a code, such as a phone number or a PIN, and not a number. */
const WHOLE = /^[+-]?(0|[1-9]\d{0,14})$/
const DECIMAL = /^[+-]?((0|[1-9]\d*)(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/
const MONEY = /^(₹|rs\.?|inr|\$|usd|us\$|€|eur|£|gbp|¥|jpy)\s*|\s*(₹|€|eur|usd|inr|kr|zł)$/gi
/** 1,234,567.89, or 12,34,567.89 as in India */
const GROUPED = /^[+-]?\d{1,3}(,\d{2,3})*,\d{3}(\.\d+)?$/

export interface Tidied {
  type: StoredType
  values: Value[]
  /** What was done to the values, if anything. */
  change: 'number' | 'percent' | 'date' | 'boolean' | 'unclear date' | null
}

/**
 * Works out what a column of text holds, and turns it into numbers or dates if every value is one.
 * `comma` is set where 1,5 means one and a half, and `spaced` where there's a space after every comma of the file.
 */
export function tidy(raw: string[], comma = false, spaced = false): Tidied {
  const trimmed = raw.map((v) => v.trim())
  if (spaced) raw = trimmed
  const filled = trimmed.filter((v) => v !== '')
  const asText = (change: Tidied['change'] = null): Tidied => ({ type: 'TEXT', values: raw.map((v) => (v.trim() === '' ? null : v)), change })
  if (!filled.length) return asText()
  const number = (v: string) => Number(v) + 0
  if (filled.every((v) => /^\+\d{8,}$/.test(v))) return asText() // phone numbers
  if (filled.every((v) => WHOLE.test(v))) return { type: 'INTEGER', values: trimmed.map((v) => (v === '' ? null : number(v))), change: null }
  if (filled.every((v) => DECIMAL.test(v))) return { type: 'REAL', values: trimmed.map((v) => (v === '' ? null : number(v))), change: null }

  const real = filled.filter((v) => !NOTHING.test(v))
  if (!real.length) return asText()
  const put = (f: (v: string) => Value) => trimmed.map((v) => (v === '' || NOTHING.test(v) ? null : f(v)))

  if (real.every((v) => /^(true|false)$/i.test(v))) return { type: 'INTEGER', values: put((v) => (/^t/i.test(v) ? 1 : 0)), change: 'boolean' }

  let percent = false
  const plain = (v: string): string | null => {
    let out = v.replace(/\u00a0|\u202f/g, ' ')
    const minus = /^\(.*\)$/.test(out) || /^-\s*\D/.test(out) // (1,200) is how accountants write -1,200
    out = out.replace(/^\((.*)\)$/, '$1').replace(/^-\s*/, '').replace(MONEY, '').trim()
    if (out.endsWith('%')) [percent, out] = [true, out.slice(0, -1).trim()]
    if (comma && /^\d{1,3}([. ]\d{3})*,\d+$|^\d+,\d+$/.test(out)) out = out.replace(/[. ]/g, '').replace(',', '.')
    else if (GROUPED.test(out)) out = out.replaceAll(',', '')
    else if (/^\d{1,3}( \d{3})+(\.\d+)?$/.test(out)) out = out.replaceAll(' ', '')
    return DECIMAL.test(out) && !/^\d{16,}$/.test(out) ? (minus && !out.startsWith('-') ? `-${out}` : out) : null
  }
  const numbers = real.map(plain)
  if (numbers.every((n) => n !== null)) {
    const whole = numbers.every((n) => WHOLE.test(n!))
    return { type: whole ? 'INTEGER' : 'REAL', values: put((v) => number(plain(v)!)), change: percent ? 'percent' : 'number' }
  }

  const date = dates(real)
  if (date === 'unclear') return asText('unclear date')
  if (date) return { type: 'TEXT', values: put(date), change: 'date' }
  return asText()
}

const pad = (n: number) => String(n).padStart(2, '0')
const real = (y: number, m: number, d: number) => m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate()
const century = (y: string) => (y.length === 4 ? Number(y) : Number(y) + (Number(y) < 70 ? 2000 : 1900))
const NUMBERS = /^(\d{1,4})[/.-](\d{1,2})[/.-](\d{4}|\d{2})(?:[ T,]+(\d{1,2}:\d\d(?::\d\d)?)\s*([ap]m)?)?$/i
const NAMED = /^(?:[a-z]{3,9},?\s+)?(?:(\d{1,2})(?:st|nd|rd|th)?[\s-]+([a-z]{3,9})\.?|([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?),?[\s-]+(\d{4}|\d{2})(?:[ ,]+(\d{1,2}:\d\d(?::\d\d)?)\s*([ap]m)?)?$/i

function clock(time: string | undefined, half: string | undefined) {
  if (!time) return ''
  const [h, m, s = '00'] = time.split(':')
  const hour = half ? (Number(h) % 12) + (/^p/i.test(half) ? 12 : 0) : Number(h)
  return ` ${pad(hour)}:${m}:${s}`
}

/** A way to turn every one of these into YYYY-MM-DD, null if they aren't all dates, or 'unclear' if 03/04/2025 could be March or April. */
function dates(values: string[]): ((v: string) => string) | 'unclear' | null {
  if (values.every((v) => NAMED.test(v))) {
    const read = (v: string) => {
      const [, d1, m1, m2, d2, y, time, half] = NAMED.exec(v)!
      const [year, month, day] = [century(y), monthNamed(m1 ?? m2), Number(d1 ?? d2)]
      return real(year, month, day) ? `${year}-${pad(month)}-${pad(day)}${clock(time, half)}` : null
    }
    return values.every((v) => read(v) !== null) ? (v) => read(v)! : null
  }
  if (!values.every((v) => NUMBERS.test(v))) return null
  const read = (order: 'ymd' | 'dmy' | 'mdy') => (v: string) => {
    const [, a, b, c, time, half] = NUMBERS.exec(v)!
    if ((a.length > 2) !== (order === 'ymd')) return null
    const [y, m, d] = order === 'ymd' ? [Number(a), Number(b), Number(c)] : order === 'dmy' ? [century(c), Number(b), Number(a)] : [century(c), Number(a), Number(b)]
    return real(y, m, d) ? `${y}-${pad(m)}-${pad(d)}${clock(time, half)}` : null
  }
  const fits = (['ymd', 'dmy', 'mdy'] as const).filter((order) => values.every((v) => read(order)(v) !== null))
  if (!fits.length) return null
  // Already the way it should be
  if (fits[0] === 'ymd' && values.every((v) => /^\d{4}-\d\d-\d\d( \d\d:\d\d(:\d\d)?)?$/.test(v))) return null
  if (fits.length > 1) return values.every((v) => read(fits[0])(v) === read(fits[1])(v)) ? (v) => read(fits[0])(v)! : 'unclear'
  return (v) => read(fits[0])(v)!
}
