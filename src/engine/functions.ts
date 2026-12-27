import { SqlError } from './ast.ts'
import type { ColType, Value } from './ast.ts'
import * as dates from './dates.ts'

export interface Fn {
  /** Argument types. 'any' takes everything, a trailing '?' marks an optional argument, and a trailing '*' one that can repeat. */
  args: string[]
  type: ColType | 'same'
  run: (args: Value[]) => Value
  /** True when any NULL argument makes the result NULL. */
  strict: boolean
  /** True when the result can be NULL even if no argument is, as for a date that can't be read. */
  partial?: boolean
}

export const numeric = (n: number) => (Number.isFinite(n) ? n : null)

const text = (args: string[], run: (...args: any[]) => Value): Fn => ({ args, type: 'TEXT', strict: true, run: (a) => run(...a) })
/** A calculation that can be impossible, such as the square root of -1. The answer is NULL then. */
const real = (run: (...n: number[]) => number, args = ['number']): Fn => ({ args, type: 'REAL', strict: true, partial: true, run: (a) => numeric(run(...(a as number[]))) })
const date = (args: string[], type: ColType, run: (...args: any[]) => Value): Fn => ({ args, type, strict: true, partial: true, run: (a) => run(...a) })
const part = (unit: dates.Unit) => date(['TEXT'], 'INTEGER', (d) => dates.part(unit, d))

const MODIFIERS = ['TEXT?', 'TEXT?', 'TEXT?', 'TEXT?', 'TEXT?']

/** The functions the engine runs itself. The names other databases use for the same things are in dialect.ts. */
export const FUNCTIONS: Record<string, Fn> = {
  // Text
  UPPER: text(['TEXT'], (s) => asciiCase(s, true)),
  LOWER: text(['TEXT'], (s) => asciiCase(s, false)),
  LENGTH: { args: ['TEXT'], type: 'INTEGER', strict: true, run: ([s]) => [...String(s)].length },
  TRIM: text(['TEXT', 'TEXT?'], (s, marks) => trim(s, marks, true, true)),
  LTRIM: text(['TEXT', 'TEXT?'], (s, marks) => trim(s, marks, true, false)),
  RTRIM: text(['TEXT', 'TEXT?'], (s, marks) => trim(s, marks, false, true)),
  INSTR: { args: ['TEXT', 'TEXT'], type: 'INTEGER', strict: true, run: ([s, part]) => instr(String(s), String(part)) },
  REPLACE: text(['TEXT', 'TEXT', 'TEXT'], (s, from, to) => (from === '' ? s : s.replaceAll(from, () => to))),
  SUBSTR: text(['TEXT', 'INTEGER', 'INTEGER?'], substr),
  LEFT: text(['TEXT', 'INTEGER'], (s, n) => { const c = [...s]; return c.slice(0, n < 0 ? Math.max(0, c.length + n) : n).join('') }),
  RIGHT: text(['TEXT', 'INTEGER'], (s, n) => { const c = [...s]; return c.slice(n < 0 ? -n : Math.max(0, c.length - n)).join('') }),
  LPAD: text(['TEXT', 'INTEGER', 'TEXT?'], (s, n, fill) => pad(s, n, fill, true)),
  RPAD: text(['TEXT', 'INTEGER', 'TEXT?'], (s, n, fill) => pad(s, n, fill, false)),
  REPEAT: text(['TEXT', 'INTEGER'], (s, n) => s.repeat(Math.max(0, Math.min(n, LONGEST / Math.max(1, s.length))))),
  REVERSE: text(['TEXT'], (s) => [...s].reverse().join('')),
  INITCAP: text(['TEXT'], (s) => s.toLowerCase().replace(/[\p{L}\p{N}]+/gu, (w: string) => w[0].toUpperCase() + w.slice(1))),
  SPLIT_PART: text(['TEXT', 'TEXT', 'INTEGER'], (s, by, n) => (by === '' ? [s] : s.split(by)).at(n > 0 ? n - 1 : n) ?? ''),
  SUBSTRING_INDEX: text(['TEXT', 'TEXT', 'INTEGER'], (s, by, n) => (by === '' ? '' : (n < 0 ? s.split(by).slice(n) : s.split(by).slice(0, n)).join(by))),
  CHAR: text(['INTEGER*'], (...codes) => String.fromCodePoint(...codes.map((c) => (c >= 0 && c <= 0x10ffff ? c : 0xfffd)))),
  UNICODE: { args: ['TEXT'], type: 'INTEGER', strict: true, partial: true, run: ([s]) => String(s).codePointAt(0) ?? null },
  CONCAT: { args: ['TEXT*'], type: 'TEXT', strict: false, run: (parts) => parts.map((p) => p ?? '').join('') },
  CONCAT_WS: { args: ['TEXT', 'TEXT*'], type: 'TEXT', strict: false, partial: true, run: ([between, ...parts]) => (between === null ? null : parts.filter((p) => p !== null).join(String(between))) },
  REGEXP_LIKE: { args: ['TEXT', 'TEXT', 'TEXT?'], type: 'BOOLEAN', strict: true, run: ([s, pattern, flags = '']) => (regex(String(pattern), String(flags).replace('g', '')).test(String(s)) ? 1 : 0) },
  REGEXP_REPLACE: text(['TEXT', 'TEXT', 'TEXT', 'TEXT?'], (s, pattern, to, flags = '') => s.replace(regex(pattern, flags), to.replace(/\\(\d)/g, '$$$1'))),

  // Numbers
  FORMAT_NUMBER: { args: ['number', 'INTEGER'], type: 'TEXT', strict: true, run: ([n, digits]) => (n as number).toLocaleString('en-US', { minimumFractionDigits: Math.max(0, Math.min(20, digits as number)), maximumFractionDigits: Math.max(0, Math.min(20, digits as number)) }) },
  ABS: { args: ['number'], type: 'same', strict: true, run: ([n]) => Math.abs(n as number) },
  ROUND: { args: ['number', 'INTEGER?'], type: 'REAL', strict: true, run: ([n, digits = 0]) => roundTo(n as number, digits as number) },
  SIGN: { args: ['number'], type: 'INTEGER', strict: true, run: ([n]) => Math.sign(n as number) + 0 },
  FLOOR: { args: ['number'], type: 'same', strict: true, run: ([n]) => Math.floor(n as number) + 0 },
  CEIL: { args: ['number'], type: 'same', strict: true, run: ([n]) => Math.ceil(n as number) + 0 },
  TRUNC: { args: ['number', 'INTEGER?'], type: 'same', strict: true, run: ([n, digits = 0]) => { const by = 10 ** (digits as number); return Math.trunc(Number(((n as number) * by).toPrecision(15))) / by + 0 } },
  SQRT: real(Math.sqrt), EXP: real(Math.exp), LN: real(Math.log), LOG10: real(Math.log10), LOG2: real(Math.log2),
  LOG: real((a, b) => (b === undefined ? Math.log10(a) : Math.log(b) / Math.log(a)), ['number', 'number?']),
  POWER: real((a, b) => a ** b, ['number', 'number']),
  MOD: real((a, b) => (b === 0 ? NaN : (a % b) + 0), ['number', 'number']),
  PI: real(() => Math.PI, []),
  SIN: real(Math.sin), COS: real(Math.cos), TAN: real(Math.tan), ASIN: real(Math.asin), ACOS: real(Math.acos), ATAN: real(Math.atan),
  ATAN2: real(Math.atan2, ['number', 'number']),
  RADIANS: real((n) => (n * Math.PI) / 180), DEGREES: real((n) => (n * 180) / Math.PI),

  // Dates
  DATE: { args: MODIFIERS, type: 'TEXT', strict: true, partial: true, run: dates.DATE },
  TIME: { args: MODIFIERS, type: 'TEXT', strict: true, partial: true, run: dates.TIME },
  DATETIME: { args: MODIFIERS, type: 'TEXT', strict: true, partial: true, run: dates.DATETIME },
  STRFTIME: { args: ['TEXT', ...MODIFIERS], type: 'TEXT', strict: true, partial: true, run: dates.STRFTIME },
  JULIANDAY: { args: MODIFIERS, type: 'REAL', strict: true, partial: true, run: dates.JULIANDAY },
  YEAR: part('year'), QUARTER: part('quarter'), MONTH: part('month'), WEEK: part('week'), DAY: part('day'),
  HOUR: part('hour'), MINUTE: part('minute'), SECOND: part('second'),
  DAYOFYEAR: part('dayofyear'), DAYOFWEEK: part('dayofweek'), EPOCH: part('epoch'),
  DATE_TRUNC: date(['TEXT', 'TEXT'], 'TEXT', dates.truncate),
  DATE_ADD: date(['TEXT', 'number', 'TEXT'], 'TEXT', dates.add),
  DATEDIFF: date(['TEXT', 'TEXT', 'TEXT'], 'INTEGER', dates.difference),
  TIMESTAMPDIFF: date(['TEXT', 'TEXT', 'TEXT'], 'INTEGER', dates.elapsed),
  DATE_FORMAT: date(['TEXT', 'TEXT'], 'TEXT', dates.mysqlFormat),
  TO_CHAR: date(['TEXT', 'TEXT'], 'TEXT', dates.letterFormat),
  TO_DATE: date(['TEXT', 'TEXT?'], 'TEXT', (s, pattern) => (pattern === undefined ? dates.DATE([s]) : dates.fromLetters(s, pattern))),
  STR_TO_DATE: date(['TEXT', 'TEXT'], 'TEXT', dates.fromPercent),
  LAST_DAY: date(['TEXT'], 'TEXT', dates.lastDay),
}

/** Text made by a function stops growing here, so a typo can't fill the memory of the page. */
const LONGEST = 100_000

/** SQLite only changes the case of ASCII letters. */
function asciiCase(s: string, upper: boolean) {
  return upper ? s.replace(/[a-z]/g, (c) => c.toUpperCase()) : s.replace(/[A-Z]/g, (c) => c.toLowerCase())
}

/** Takes spaces, or any of `marks`, off the ends. */
function trim(s: string, marks: string | undefined, start: boolean, end: boolean) {
  const chars = [...s]
  const drop = new Set(marks === undefined ? [' '] : [...marks])
  let [from, to] = [0, chars.length]
  while (start && from < to && drop.has(chars[from])) from++
  while (end && to > from && drop.has(chars[to - 1])) to--
  return chars.slice(from, to).join('')
}

/** Position of the first match, counting from 1, or 0 */
function instr(s: string, part: string) {
  const at = s.indexOf(part)
  return at < 0 ? 0 : [...s.slice(0, at)].length + 1
}

/** toFixed rounds the exact binary value and sends ties away from zero, which is what SQLite does. */
function roundTo(n: number, digits: number) {
  return Number(n.toFixed(Math.max(0, Math.min(30, digits)))) + 0
}

/** SQL's SUBSTR counts from 1, counts from the end when negative, and treats 0 as "one before the start". */
function substr(s: string, start: number, length?: number) {
  const chars = [...s]
  let from = start > 0 ? start - 1 : start < 0 ? chars.length + start : -1
  let to = length === undefined ? chars.length : from + length
  if (length !== undefined && length < 0) [from, to] = [from + length, from]
  return chars.slice(Math.max(0, from), Math.max(0, to)).join('')
}

function pad(s: string, length: number, fill = ' ', left: boolean) {
  const chars = [...s]
  const n = Math.max(0, Math.min(length, LONGEST))
  if (chars.length >= n || fill === '') return chars.slice(0, n).join('')
  const extra = [...fill.repeat(Math.ceil((n - chars.length) / [...fill].length))].slice(0, n - chars.length).join('')
  return left ? extra + s : s + extra
}

let last = { key: '', regex: /(?:)/ }
/** The pattern language is JavaScript's, with the [[:digit:]] style of naming letters added. */
function regex(pattern: string, flags: string) {
  const key = `${flags}/${pattern}`
  if (key === last.key) return last.regex
  const classes: Record<string, string> = { digit: '0-9', alpha: 'a-zA-Z', alnum: 'a-zA-Z0-9', upper: 'A-Z', lower: 'a-z', space: '\\s', punct: '!-\\/:-@\\[-`{-~' }
  const source = pattern.replace(/\[:(\w+):\]/g, (all, name) => classes[name] ?? all)
  try {
    last = { key, regex: new RegExp(source, [...new Set(flags.replace(/[^gi]/g, ''))].join('')) }
  } catch {
    throw new SqlError(`'${pattern}' isn't a valid regular expression.`)
  }
  return last.regex
}
