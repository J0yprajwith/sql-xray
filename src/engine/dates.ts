import type { Value } from './ast.ts'

/** Dates are stored as text, such as '2026-03-15' or '2026-03-15 18:30:00', the way SQLite does it. Everything is in UTC. */

const DAY = 86_400_000
/** Julian day number of 1970-01-01 00:00 */
const EPOCH = 2440587.5

function parse(text: string): Date | null {
  if (text.toLowerCase() === 'now') return new Date()
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d)(?::(\d\d)(\.\d+)?)?)?$/.exec(text.trim())
  if (!m) return null
  const [year, month, day, hour = 0, minute = 0, second = 0] = m.slice(1, 7).map((x) => (x === undefined ? undefined : Number(x))) as number[]
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, Math.round(Number(m[7] ?? 0) * 1000))
  return date
}

/** '+3 days', 'start of month' and so on. Returns null for anything else. */
function modify(date: Date, modifier: string): Date | null {
  const d = new Date(date)
  const text = modifier.trim().toLowerCase()
  if (text === 'start of day') return d.setUTCHours(0, 0, 0, 0), d
  if (text === 'start of month') return d.setUTCDate(1), d.setUTCHours(0, 0, 0, 0), d
  if (text === 'start of year') return d.setUTCMonth(0, 1), d.setUTCHours(0, 0, 0, 0), d
  const weekday = /^weekday ([0-6])$/.exec(text)
  if (weekday) return d.setUTCDate(d.getUTCDate() + ((Number(weekday[1]) - d.getUTCDay() + 7) % 7)), d
  const shift = /^([+-]?\d+(?:\.\d+)?) (second|minute|hour|day|month|year)s?$/.exec(text)
  if (!shift) return null
  const n = Number(shift[1])
  if (shift[2] === 'month') d.setUTCMonth(d.getUTCMonth() + Math.trunc(n))
  else if (shift[2] === 'year') d.setUTCFullYear(d.getUTCFullYear() + Math.trunc(n))
  else d.setTime(d.getTime() + n * { second: 1000, minute: 60_000, hour: 3_600_000, day: DAY }[shift[2] as 'second' | 'minute' | 'hour' | 'day'])
  return d
}

function resolve([text, ...modifiers]: Value[]): Date | null {
  let date = parse(String(text))
  for (const m of modifiers) date = date && modify(date, String(m))
  return date
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0')

function format(pattern: string, d: Date): string {
  const dayOfYear = Math.floor((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / DAY)
  const parts: Record<string, () => string> = {
    d: () => pad(d.getUTCDate()), m: () => pad(d.getUTCMonth() + 1), Y: () => pad(d.getUTCFullYear(), 4),
    H: () => pad(d.getUTCHours()), M: () => pad(d.getUTCMinutes()), S: () => pad(d.getUTCSeconds()),
    j: () => pad(dayOfYear + 1, 3), w: () => String(d.getUTCDay()),
    W: () => pad(Math.floor((dayOfYear + 7 - ((d.getUTCDay() + 6) % 7)) / 7)),
    s: () => String(Math.floor(d.getTime() / 1000)),
    F: () => format('%Y-%m-%d', d), T: () => format('%H:%M:%S', d), '%': () => '%',
  }
  return pattern.replace(/%(.)/g, (all, c: string) => parts[c]?.() ?? all)
}

const formatted = (pattern: string) => (args: Value[]) => {
  const date = resolve(args)
  return date && format(pattern, date)
}

export const DATE = formatted('%Y-%m-%d')
export const DATETIME = formatted('%Y-%m-%d %H:%M:%S')
export const TIME = formatted('%H:%M:%S')
export const STRFTIME = ([pattern, ...rest]: Value[]) => formatted(String(pattern))(rest)
export const JULIANDAY = (args: Value[]) => {
  const date = resolve(args)
  return date && date.getTime() / DAY + EPOCH
}
