import { SqlError } from './ast.ts'
import type { Value } from './ast.ts'

/** Dates are stored as text, such as '2026-03-15' or '2026-03-15 18:30:00', the way SQLite does it. Everything is in UTC. */

const DAY = 86_400_000
/** Julian day number of 1970-01-01 00:00 */
const EPOCH = 2440587.5

/** Reads 2026-03-15, 2026-03-15 18:30, 2026-03-15T18:30:00.5Z or 18:30. A time zone at the end is turned into UTC, and a time alone is on 1 January 2000. */
function parse(text: string): Date | null {
  const plain = text.trim()
  if (plain.toLowerCase() === 'now') return new Date()
  const m = /^(?:(\d{4})-(\d\d)-(\d\d)(?:[ T]+|$))?(?:(\d\d):(\d\d)(?::(\d\d)(\.\d+)?)?\s*(?:Z|([+-])(\d\d):?(\d\d)?)?)?$/i.exec(plain)
  if (!m || (m[1] === undefined && m[4] === undefined)) return null
  const [year, month, day, hour, minute, second] = [m[1] ?? 2000, m[2] ?? 1, m[3] ?? 1, m[4] ?? 0, m[5] ?? 0, m[6] ?? 0].map(Number)
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, Math.round(Number(m[7] ?? 0) * 1000))
  const offset = m[8] ? (Number(m[9]) * 60 + Number(m[10] ?? 0)) * (m[8] === '-' ? -1 : 1) : 0
  return offset ? new Date(date.getTime() - offset * 60_000) : date
}

const HOW = "Use one such as '+3 days', '-1 month', 'start of month' or 'weekday 1'."

/** '+3 days', 'start of month' and so on. Returns null for anything else. */
function modify(date: Date, modifier: string): Date | null {
  const d = new Date(date)
  const text = modifier.trim().toLowerCase()
  if (text === 'utc' || text === 'localtime') return d // everything here is in UTC
  if (text === 'start of day') return d.setUTCHours(0, 0, 0, 0), d
  if (text === 'start of month') return d.setUTCDate(1), d.setUTCHours(0, 0, 0, 0), d
  if (text === 'start of year') return d.setUTCMonth(0, 1), d.setUTCHours(0, 0, 0, 0), d
  const weekday = /^weekday ([0-6])$/.exec(text)
  if (weekday) return d.setUTCDate(d.getUTCDate() + ((Number(weekday[1]) - d.getUTCDay() + 7) % 7)), d
  const shift = /^([+-]?\d+(?:\.\d+)?) *(second|minute|hour|day|month|year)s?$/.exec(text)
  if (!shift) throw new SqlError(`'${modifier}' isn't a way to change a date. ${HOW}`)
  const n = Number(shift[1])
  if (shift[2] === 'month') d.setUTCMonth(d.getUTCMonth() + Math.trunc(n))
  else if (shift[2] === 'year') d.setUTCFullYear(d.getUTCFullYear() + Math.trunc(n))
  else d.setTime(d.getTime() + n * { second: 1000, minute: 60_000, hour: 3_600_000, day: DAY }[shift[2] as 'second' | 'minute' | 'hour' | 'day'])
  return Number.isNaN(d.getTime()) ? null : d
}

function resolve([text = 'now', ...modifiers]: Value[]): Date | null {
  // DATE(1700000000, 'unixepoch') counts seconds from 1970.
  if (String(modifiers[0]).trim().toLowerCase() === 'unixepoch') {
    const seconds = Number(text)
    const date = new Date(seconds * 1000)
    return String(text).trim() === '' || Number.isNaN(date.getTime()) ? null : modifiers.slice(1).reduce<Date | null>((d, m) => d && modify(d, String(m)), date)
  }
  let date = parse(String(text))
  // A plain number is a Julian day, the way SQLite counts.
  if (!date && /^\d+(\.\d+)?$/.test(String(text)) && Number(text) < 5_373_485) date = new Date(Math.round((Number(text) - EPOCH) * DAY))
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
    e: () => String(d.getUTCDate()).padStart(2), k: () => String(d.getUTCHours()).padStart(2),
    I: () => pad(d.getUTCHours() % 12 || 12), l: () => String(d.getUTCHours() % 12 || 12).padStart(2),
    p: () => (d.getUTCHours() < 12 ? 'AM' : 'PM'), P: () => (d.getUTCHours() < 12 ? 'am' : 'pm'),
    R: () => format('%H:%M', d), f: () => `${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`,
    u: () => String(d.getUTCDay() || 7), J: () => String(d.getTime() / DAY + EPOCH),
    U: () => pad(Math.floor((dayOfYear + 7 - d.getUTCDay()) / 7)), V: () => pad(isoWeek(d)),
    G: () => pad(new Date(monday(d).getTime() + 3 * DAY).getUTCFullYear(), 4), g: () => pad(new Date(monday(d).getTime() + 3 * DAY).getUTCFullYear() % 100),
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

// ── what other databases offer ─────────────────────────────────────

export type Unit = 'epoch' | 'second' | 'minute' | 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year' | 'dayofweek' | 'dayofyear'

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

const year = (d: Date) => d.getUTCFullYear()
const month = (d: Date) => d.getUTCMonth()
/** Midnight on the Monday of this date's week. */
const monday = (d: Date) => new Date(Date.UTC(year(d), month(d), d.getUTCDate() - ((d.getUTCDay() + 6) % 7)))
/** Week 1 is the one with the first Thursday of the year in it, as in ISO 8601. */
function isoWeek(d: Date) {
  const thursday = new Date(monday(d).getTime() + 3 * DAY)
  return Math.floor((thursday.getTime() - Date.UTC(year(thursday), 0, 1)) / (7 * DAY)) + 1
}

const PARTS: Record<Unit, (d: Date) => number> = {
  year, month: (d) => month(d) + 1, day: (d) => d.getUTCDate(),
  hour: (d) => d.getUTCHours(), minute: (d) => d.getUTCMinutes(), second: (d) => d.getUTCSeconds(),
  quarter: (d) => Math.floor(month(d) / 3) + 1, week: isoWeek,
  dayofweek: (d) => d.getUTCDay() + 1, // Sunday is 1, as in MySQL and SQL Server
  dayofyear: (d) => Math.floor((d.getTime() - Date.UTC(year(d), 0, 1)) / DAY) + 1,
  epoch: (d) => Math.floor(d.getTime() / 1000),
}

export function part(unit: Unit, text: string): Value {
  const d = parse(text)
  return d && PARTS[unit](d)
}

const SHORT: Record<string, Unit> = {
  yy: 'year', yyyy: 'year', y: 'year', qq: 'quarter', q: 'quarter', mm: 'month', m: 'month', wk: 'week', ww: 'week', isowk: 'week', iso_week: 'week', isoweek: 'week',
  dd: 'day', d: 'day', hh: 'hour', h: 'hour', mi: 'minute', n: 'minute', min: 'minute', ss: 'second', s: 'second', sec: 'second',
  dw: 'dayofweek', weekday: 'dayofweek', dy: 'dayofyear', doy: 'dayofyear',
}
/** 'months', 'MONTH' and SQL Server's 'mm' all mean the same. Returns null for anything else. */
export function unitOf(name: string): Unit | null {
  const plain = name.trim().toLowerCase()
  for (const n of [plain, plain.replace(/s$/, '')]) {
    if (Object.hasOwn(PARTS, n)) return n as Unit
    if (Object.hasOwn(SHORT, n)) return SHORT[n]
  }
  return null
}

const isDay = (text: string) => /^\s*\d{4}-\d\d-\d\d\s*$/.test(text)
const DATE_ONLY = '%Y-%m-%d'
const WITH_TIME = '%Y-%m-%d %H:%M:%S'
/** Months and years don't all have the same length, so these move on the calendar. */
const CALENDAR: Partial<Record<Unit, number>> = { month: 1, quarter: 3, year: 12 }
const CLOCK: Partial<Record<Unit, number>> = { second: 1000, minute: 60_000, hour: 3_600_000, day: DAY, week: 7 * DAY }

/** The start of the hour, day, month and so on that a date is in. */
export function truncate(unit: string, text: string): Value {
  const [d, u] = [parse(text), unitOf(unit)]
  if (!d || !u) return null
  if (u === 'week') return format(DATE_ONLY, monday(d))
  if (CALENDAR[u]) return format(DATE_ONLY, new Date(Date.UTC(year(d), u === 'year' ? 0 : month(d) - (month(d) % CALENDAR[u]), 1)))
  if (u === 'day') return format(DATE_ONLY, d)
  return CLOCK[u] ? format(WITH_TIME, new Date(d.getTime() - (d.getTime() % CLOCK[u]))) : null
}

/** One month after 31 January is the last day of February, not some day in March. */
function addMonths(d: Date, n: number) {
  const to = new Date(d)
  to.setUTCDate(1)
  to.setUTCMonth(month(d) + n)
  to.setUTCDate(Math.min(d.getUTCDate(), new Date(Date.UTC(year(to), month(to) + 1, 0)).getUTCDate()))
  return to
}

/** A date stays a date, unless hours or anything smaller are added to it. */
export function add(text: string, n: number, unit: string): Value {
  const [d, u] = [parse(text), unitOf(unit)]
  if (!d || !u) return null
  const to = CALENDAR[u] ? addMonths(d, Math.trunc(n) * CALENDAR[u]) : CLOCK[u] ? new Date(d.getTime() + n * CLOCK[u]) : null
  if (!to || Number.isNaN(to.getTime())) return null
  return format(isDay(text) && (CALENDAR[u] || (CLOCK[u]! >= DAY && Number.isInteger(n))) ? DATE_ONLY : WITH_TIME, to)
}

/** How many times the calendar moves on to a new day, month and so on between two dates. */
export function difference(unit: string, from: string, to: string): Value {
  const [a, b, u] = [parse(from), parse(to), unitOf(unit)]
  if (!a || !b || !u) return null
  if (u === 'week') return Math.round((sunday(b) - sunday(a)) / (7 * DAY))
  if (CALENDAR[u]) return Math.floor((year(b) * 12 + month(b)) / CALENDAR[u]) - Math.floor((year(a) * 12 + month(a)) / CALENDAR[u])
  return CLOCK[u] ? Math.floor(b.getTime() / CLOCK[u]) - Math.floor(a.getTime() / CLOCK[u]) : null
}
const sunday = (d: Date) => Date.UTC(year(d), month(d), d.getUTCDate() - d.getUTCDay())

/** Whole days, months and so on that have gone by, the way an age is counted. */
export function elapsed(unit: string, from: string, to: string): Value {
  const [a, b, u] = [parse(from), parse(to), unitOf(unit)]
  if (!a || !b || !u) return null
  if (CLOCK[u]) return Math.trunc((b.getTime() - a.getTime()) / CLOCK[u]) + 0
  if (!CALENDAR[u]) return null
  let months = (year(b) - year(a)) * 12 + month(b) - month(a)
  if (months > 0 && addMonths(a, months) > b) months--
  if (months < 0 && addMonths(a, months) < b) months++
  return Math.trunc(months / CALENDAR[u]) + 0
}

export function lastDay(text: string): Value {
  const d = parse(text)
  return d && format(DATE_ONLY, new Date(Date.UTC(year(d), month(d) + 1, 0)))
}

const hour12 = (d: Date) => d.getUTCHours() % 12 || 12
const half = (d: Date) => (d.getUTCHours() < 12 ? 'AM' : 'PM')
const suffix = (n: number) => (n % 100 >= 11 && n % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'))

/** MySQL's DATE_FORMAT: %Y-%m-%d. Its letters aren't the ones STRFTIME uses, so %M is a month's name here. */
export function mysqlFormat(text: string, pattern: string): Value {
  const d = parse(text)
  if (!d) return null
  const parts: Record<string, () => string | number> = {
    Y: () => pad(year(d), 4), y: () => pad(year(d) % 100), m: () => pad(month(d) + 1), c: () => month(d) + 1, M: () => MONTHS[month(d)], b: () => MONTHS[month(d)].slice(0, 3),
    d: () => pad(d.getUTCDate()), e: () => d.getUTCDate(), D: () => d.getUTCDate() + suffix(d.getUTCDate()), j: () => pad(PARTS.dayofyear(d), 3),
    W: () => WEEKDAYS[d.getUTCDay()], a: () => WEEKDAYS[d.getUTCDay()].slice(0, 3), w: () => d.getUTCDay(), v: () => pad(isoWeek(d)),
    H: () => pad(d.getUTCHours()), k: () => d.getUTCHours(), h: () => pad(hour12(d)), I: () => pad(hour12(d)), l: () => hour12(d),
    i: () => pad(d.getUTCMinutes()), s: () => pad(d.getUTCSeconds()), S: () => pad(d.getUTCSeconds()), p: () => half(d),
    T: () => format('%H:%M:%S', d), r: () => `${pad(hour12(d))}:${format('%M:%S', d)} ${half(d)}`,
  }
  return pattern.replace(/%(.)/g, (_, c: string) => String(parts[c]?.() ?? c))
}

/** TO_CHAR in PostgreSQL and Oracle, and FORMAT in SQL Server: YYYY-MM-DD. Text in double quotes is kept as it is. */
export function letterFormat(text: string, pattern: string): Value {
  const d = parse(text)
  if (!d) return null
  const name = (full: string, like: string) => (like === like.toUpperCase() ? full.toUpperCase() : like === like.toLowerCase() ? full.toLowerCase() : full)
  const [m, w] = [MONTHS[month(d)], WEEKDAYS[d.getUTCDay()]]
  return pattern.replace(/"([^"]*)"|FM|YYYY|YY|MONTH|MON|MM|MI|DDD|DAY|DD|DY|HH24|HH12|HH|SS|IW|WW|AM|PM|Q/gi, (c, kept?: string) => {
    if (kept !== undefined) return kept
    switch (c.toUpperCase()) {
      case 'YYYY': return pad(year(d), 4)
      case 'YY': return pad(year(d) % 100)
      case 'MONTH': return name(m, c)
      case 'MON': return name(m.slice(0, 3), c)
      case 'MM': return pad(month(d) + 1)
      case 'MI': return pad(d.getUTCMinutes())
      case 'DDD': return pad(PARTS.dayofyear(d), 3)
      case 'DAY': return name(w, c)
      case 'DY': return name(w.slice(0, 3), c)
      case 'DD': return pad(d.getUTCDate())
      case 'HH24': return pad(d.getUTCHours())
      case 'HH12': case 'HH': return pad(hour12(d))
      case 'SS': return pad(d.getUTCSeconds())
      case 'IW': return pad(isoWeek(d))
      case 'WW': return pad(Math.floor((PARTS.dayofyear(d) - 1) / 7) + 1)
      case 'AM': case 'PM': return half(d)
      case 'Q': return String(PARTS.quarter(d))
      default: return '' // FM only drops padding, and there is none
    }
  })
}

/** SQL Server writes the same thing with letters whose case matters: yyyy-MM-dd HH:mm. */
export const fromDotNet = (pattern: string) =>
  pattern.replace(/yyyy|yy|MMMM|MMM|MM|dddd|ddd|dd|HH|hh|mm|ss|tt/g, (c) => ({
    yyyy: 'YYYY', yy: 'YY', MMMM: 'Month', MMM: 'Mon', MM: 'MM', dddd: 'Day', ddd: 'Dy', dd: 'DD', HH: 'HH24', hh: 'HH12', mm: 'MI', ss: 'SS', tt: 'AM',
  })[c]!)

/** What each part of a pattern looks like in text, for reading a date back. */
const READ: Record<string, [string, (value: string, into: number[]) => void]> = {
  YYYY: ['(\\d{4})', (v, d) => (d[0] = Number(v))], YY: ['(\\d\\d)', (v, d) => (d[0] = Number(v) + (Number(v) < 70 ? 2000 : 1900))],
  MONTH: ['([a-z]+)', (v, d) => (d[1] = monthNamed(v))], MON: ['([a-z]{3})', (v, d) => (d[1] = monthNamed(v))], MM: ['(\\d\\d?)', (v, d) => (d[1] = Number(v))],
  DD: ['(\\d\\d?)', (v, d) => (d[2] = Number(v))], HH24: ['(\\d\\d?)', (v, d) => (d[3] = Number(v))], HH12: ['(\\d\\d?)', (v, d) => (d[3] = Number(v) % 12)], HH: ['(\\d\\d?)', (v, d) => (d[3] = Number(v) % 12)],
  MI: ['(\\d\\d?)', (v, d) => (d[4] = Number(v))], SS: ['(\\d\\d?)', (v, d) => (d[5] = Number(v))], AM: ['([ap]m)', (v, d) => (d[6] = /^p/i.test(v) ? 12 : 0)], PM: ['([ap]m)', (v, d) => (d[6] = /^p/i.test(v) ? 12 : 0)],
}
export const monthNamed = (name: string) => MONTHS.findIndex((m) => m.slice(0, 3).toLowerCase() === name.slice(0, 3).toLowerCase()) + 1

/** TO_DATE('17-11-2025', 'DD-MM-YYYY'). The result has a time only if the pattern does. */
export function fromLetters(text: string, pattern: string): Value {
  const parts: string[] = []
  const source = pattern.replace(/YYYY|YY|MONTH|MON|MM|MI|DD|HH24|HH12|HH|SS|AM|PM|[^a-z0-9]/gi, (c) => {
    const known = READ[c.toUpperCase()]
    if (!known) return /\s/.test(c) ? '\\s+' : `\\${c}`
    parts.push(c.toUpperCase())
    return known[0]
  })
  const found = new RegExp(`^\\s*${source}\\s*$`, 'i').exec(text)
  if (!found || !parts.length) return null
  const d = [1970, 1, 1, 0, 0, 0, 0]
  parts.forEach((p, i) => READ[p][1](found[i + 1], d))
  const [y, m, day, h, min, sec, noon] = d
  const iso = `${pad(y, 4)}-${pad(m)}-${pad(day)}`
  const date = parse(`${iso} ${pad(h + noon)}:${pad(min)}:${pad(sec)}`)
  if (!date || date.getUTCDate() !== day) return null // 31 April
  return parts.some((p) => /^(HH|MI|SS)/.test(p)) ? format(WITH_TIME, date) : iso
}
/** MySQL's STR_TO_DATE('17/11/2025', '%d/%m/%Y') */
export const fromPercent = (text: string, pattern: string) =>
  fromLetters(text, pattern.replace(/%(.)/g, (_, c: string) => ({ Y: 'YYYY', y: 'YY', m: 'MM', c: 'MM', d: 'DD', e: 'DD', M: 'MONTH', b: 'MON', H: 'HH24', k: 'HH24', h: 'HH12', I: 'HH12', l: 'HH12', i: 'MI', s: 'SS', S: 'SS', p: 'AM', T: 'HH24:MI:SS' })[c] ?? c))
