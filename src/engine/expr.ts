import type { ColType, Expr, Frame, OrderItem, Row, Value } from './ast.ts'
import * as dates from './dates.ts'

export const TRUE: Expr = { kind: 'lit', value: 1, type: 'BOOLEAN' }
export const FALSE: Expr = { kind: 'lit', value: 0, type: 'BOOLEAN' }

export function children(e: Expr): Expr[] {
  switch (e.kind) {
    case 'lit': case 'col': case 'outer': return []
    case 'bin': return [e.left, e.right]
    case 'not': case 'neg': case 'isnull': case 'cast': return [e.arg]
    case 'in': return [e.arg, ...e.list]
    case 'like': return [e.arg, e.pattern]
    case 'case': return [...e.whens.flatMap((w) => [w.when, w.then]), ...(e.otherwise ? [e.otherwise] : [])]
    case 'func': return e.args
    case 'agg': return [...(e.arg ? [e.arg] : []), ...(e.order ?? []).map((o) => o.expr)]
    case 'sub': return e.arg ? [e.arg] : []
    case 'win': return [...e.args, ...e.partition, ...e.order.map((o) => o.expr)]
  }
}

/** Rebuild an expression with `f` applied to each direct child. */
export function mapChildren(e: Expr, f: (child: Expr) => Expr): Expr {
  switch (e.kind) {
    case 'lit': case 'col': case 'outer': return e
    case 'bin': return { ...e, left: f(e.left), right: f(e.right) }
    case 'not': case 'neg': case 'isnull': case 'cast': return { ...e, arg: f(e.arg) }
    case 'in': return { ...e, arg: f(e.arg), list: e.list.map(f) }
    case 'like': return { ...e, arg: f(e.arg), pattern: f(e.pattern) }
    case 'case': return { ...e, whens: e.whens.map((w) => ({ when: f(w.when), then: f(w.then) })), otherwise: e.otherwise && f(e.otherwise) }
    case 'func': return { ...e, args: e.args.map(f) }
    case 'agg': return { ...e, arg: e.arg && f(e.arg), ...(e.order && { order: e.order.map((o) => ({ ...o, expr: f(o.expr) })) }) }
    case 'sub': return { ...e, arg: e.arg && f(e.arg) }
    case 'win': return { ...e, args: e.args.map(f), partition: e.partition.map(f), order: e.order.map((o) => ({ ...o, expr: f(o.expr) })) }
  }
}

export function columnsOf(e: Expr, into = new Set<string>()): Set<string> {
  if (e.kind === 'col') into.add(e.id)
  else for (const c of children(e)) columnsOf(c, into)
  return into
}

/** The table aliases an expression reads from. */
export function tablesOf(e: Expr): Set<string> {
  return new Set([...columnsOf(e)].map((id) => id.slice(0, id.indexOf('.'))))
}

/** Swap columns for the expressions they stand for. */
export function substitute(e: Expr, by: ReadonlyMap<string, Expr>): Expr {
  if (e.kind === 'col') return by.get(e.id) ?? e
  return mapChildren(e, (c) => substitute(c, by))
}

/** True when any part of the expression passes the test. */
export function some(e: Expr, test: (part: Expr) => boolean): boolean {
  return test(e) || children(e).some((c) => some(c, test))
}
export const hasOuter = (e: Expr) => some(e, (x) => x.kind === 'outer')

export function splitAnd(e: Expr | null): Expr[] {
  if (!e) return []
  return e.kind === 'bin' && e.op === 'AND' ? [...splitAnd(e.left), ...splitAnd(e.right)] : [e]
}

export function joinAnd(parts: Expr[]): Expr | null {
  if (!parts.length) return null
  return parts.reduce((left, right) => ({ kind: 'bin', op: 'AND', left, right, type: 'BOOLEAN' }))
}

// ── printing ───────────────────────────────────────────────────────

const LEVEL: Record<string, number> = { OR: 1, AND: 2, '=': 4, '<>': 4, IS: 4, 'IS NOT': 4, '<': 5, '<=': 5, '>': 5, '>=': 5, '+': 6, '-': 6, '*': 7, '/': 7, '%': 7, '||': 8 }

/** Turn an expression back into SQL. Equal text means equal expressions, so this doubles as a key. */
export function show(e: Expr, parent = 0): string {
  const wrap = (level: number, text: string) => (level <= parent ? `(${text})` : text)
  switch (e.kind) {
    case 'lit':
      if (e.value === null) return 'NULL'
      if (e.type === 'BOOLEAN') return e.value ? 'TRUE' : 'FALSE'
      if (e.type === 'TEXT') return `'${String(e.value).replaceAll("'", "''")}'`
      return e.type === 'REAL' && Number.isInteger(e.value) ? `${e.value}.0` : String(e.value)
    case 'col':
      if (e.id.startsWith('#')) return e.name // a computed column: show the expression it came from
      return e.id || (e.table ? `${e.table}.${e.name}` : e.name)
    case 'bin': {
      const level = LEVEL[e.op]
      return wrap(level, `${show(e.left, level - 1)} ${e.op} ${show(e.right, level)}`)
    }
    case 'not': return wrap(3, `NOT ${show(e.arg, 3)}`)
    case 'neg': return `-${show(e.arg, 9)}`
    case 'isnull': return wrap(4, `${show(e.arg, 4)} IS ${e.negated ? 'NOT ' : ''}NULL`)
    case 'in': return wrap(4, `${show(e.arg, 4)} ${e.negated ? 'NOT ' : ''}IN (${e.list.map((x) => show(x)).join(', ')})`)
    case 'like': return wrap(4, `${show(e.arg, 4)} ${e.negated ? 'NOT ' : ''}LIKE ${show(e.pattern, 4)}${e.escape === undefined ? '' : ` ESCAPE '${e.escape.replace("'", "''")}'`}`)
    case 'case':
      return `CASE ${e.whens.map((w) => `WHEN ${show(w.when)} THEN ${show(w.then)}`).join(' ')}${e.otherwise ? ` ELSE ${show(e.otherwise)}` : ''} END`
    case 'func': return `${e.name}(${e.args.map((a) => show(a)).join(', ')})`
    case 'cast': return `CAST(${show(e.arg)} AS ${e.type})`
    case 'agg': {
      const separator = e.separator === undefined || e.separator === ',' ? '' : `, '${e.separator.replaceAll("'", "''")}'`
      return `${e.fn}(${e.distinct ? 'DISTINCT ' : ''}${e.arg ? show(e.arg) : '*'}${separator}${e.order?.length ? ` ORDER BY ${showOrder(e.order)}` : ''})`
    }
    case 'outer': return e.id.startsWith('#') ? e.name : e.id
    case 'sub': return e.mode === 'scalar' ? e.text : e.mode === 'exists' ? `EXISTS ${e.text}` : wrap(4, `${show(e.arg!, 4)} IN ${e.text}`)
    case 'win': {
      const args = e.args.length ? e.args.map((a) => show(a)).join(', ') : e.fn === 'COUNT' ? '*' : ''
      const inside = [
        ...(e.partition.length ? [`PARTITION BY ${e.partition.map((p) => show(p)).join(', ')}`] : []),
        ...(e.order.length ? [`ORDER BY ${showOrder(e.order)}`] : []),
        ...(e.frame ? [showFrame(e.frame)] : []),
      ]
      return `${e.fn}(${args}) OVER (${inside.join(' ')})`
    }
  }
}

export const showOrder = (order: readonly OrderItem[]) =>
  order.map((o) => show(o.expr) + (o.desc ? ' DESC' : '') + (o.nulls ? ` NULLS ${o.nulls.toUpperCase()}` : '')).join(', ')

export function showFrame(f: Frame) {
  const edge = (e: Frame['start']) =>
    e.kind === 'current' ? 'CURRENT ROW' : `${e.kind === 'unbounded' ? 'UNBOUNDED' : Math.abs(e.offset)} ${e.offset < 0 ? 'PRECEDING' : 'FOLLOWING'}`
  return `${f.unit.toUpperCase()} BETWEEN ${edge(f.start)} AND ${edge(f.end)}`
}

// ── functions ──────────────────────────────────────────────────────

interface Fn {
  /** Argument types, or 'any'. A trailing '?' marks an optional argument. */
  args: string[]
  type: ColType | 'same'
  run: (args: Value[]) => Value
  /** True when any NULL argument makes the result NULL. */
  strict: boolean
  /** True when the result can be NULL even if no argument is, as for a date that can't be read. */
  partial?: boolean
}

const numeric = (n: number) => (Number.isFinite(n) ? n : null)

export const FUNCTIONS: Record<string, Fn> = {
  UPPER: { args: ['TEXT'], type: 'TEXT', strict: true, run: ([s]) => asciiCase(String(s), true) },
  LOWER: { args: ['TEXT'], type: 'TEXT', strict: true, run: ([s]) => asciiCase(String(s), false) },
  LENGTH: { args: ['TEXT'], type: 'INTEGER', strict: true, run: ([s]) => [...String(s)].length },
  LTRIM: { args: ['TEXT'], type: 'TEXT', strict: true, run: ([s]) => String(s).replace(/^ +/, '') },
  RTRIM: { args: ['TEXT'], type: 'TEXT', strict: true, run: ([s]) => String(s).replace(/ +$/, '') },
  INSTR: { args: ['TEXT', 'TEXT'], type: 'INTEGER', strict: true, run: ([s, part]) => instr(String(s), String(part)) },
  SIGN: { args: ['number'], type: 'INTEGER', strict: true, run: ([n]) => Math.sign(n as number) + 0 },
  FLOOR: { args: ['number'], type: 'same', strict: true, run: ([n]) => Math.floor(n as number) + 0 },
  CEIL: { args: ['number'], type: 'same', strict: true, run: ([n]) => Math.ceil(n as number) + 0 },
  DATE: { args: ['TEXT', 'TEXT?', 'TEXT?', 'TEXT?', 'TEXT?'], type: 'TEXT', strict: true, partial: true, run: dates.DATE },
  TIME: { args: ['TEXT', 'TEXT?', 'TEXT?', 'TEXT?', 'TEXT?'], type: 'TEXT', strict: true, partial: true, run: dates.TIME },
  DATETIME: { args: ['TEXT', 'TEXT?', 'TEXT?', 'TEXT?', 'TEXT?'], type: 'TEXT', strict: true, partial: true, run: dates.DATETIME },
  STRFTIME: { args: ['TEXT', 'TEXT', 'TEXT?', 'TEXT?', 'TEXT?', 'TEXT?'], type: 'TEXT', strict: true, partial: true, run: dates.STRFTIME },
  JULIANDAY: { args: ['TEXT', 'TEXT?', 'TEXT?', 'TEXT?', 'TEXT?'], type: 'REAL', strict: true, partial: true, run: dates.JULIANDAY },
  TRIM: { args: ['TEXT'], type: 'TEXT', strict: true, run: ([s]) => String(s).replace(/^ +| +$/g, '') },
  REPLACE: { args: ['TEXT', 'TEXT', 'TEXT'], type: 'TEXT', strict: true, run: ([s, from, to]) => (from === '' ? s : String(s).replaceAll(String(from), () => String(to))) },
  ABS: { args: ['number'], type: 'same', strict: true, run: ([n]) => Math.abs(n as number) },
  ROUND: { args: ['number', 'INTEGER?'], type: 'REAL', strict: true, run: ([n, digits = 0]) => roundTo(n as number, digits as number) },
  SUBSTR: { args: ['TEXT', 'INTEGER', 'INTEGER?'], type: 'TEXT', strict: true, run: ([s, start, length]) => substr(String(s), start as number, length as number | undefined) },
}

/** SQLite only changes the case of ASCII letters. */
function asciiCase(s: string, upper: boolean) {
  return upper ? s.replace(/[a-z]/g, (c) => c.toUpperCase()) : s.replace(/[A-Z]/g, (c) => c.toLowerCase())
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

// ── evaluation ─────────────────────────────────────────────────────

export type Compiled = (row: Row) => Value

/** The current values of the outer columns that a running subquery can see. */
export type Params = Map<string, { value: Value }>
const NO_PARAMS: Params = new Map()

/** Compile an expression to a closure. `slots` says where each column sits in the row. */
export function compile(e: Expr, slots: Map<string, number>, params: Params = NO_PARAMS): Compiled {
  const sub = (x: Expr) => compile(x, slots, params)
  switch (e.kind) {
    case 'lit': {
      const v = e.value
      return () => v
    }
    case 'col': {
      const at = slots.get(e.id)
      if (at === undefined) throw new Error(`Column ${e.id} is missing from ${[...slots.keys()].join(', ') || 'an empty row'}`)
      return (row) => row[at]
    }
    case 'bin': return compileBinary(e, sub)
    case 'not': {
      const arg = sub(e.arg)
      return (row) => {
        const v = arg(row)
        return v === null ? null : v ? 0 : 1
      }
    }
    case 'neg': {
      const arg = sub(e.arg)
      return (row) => {
        const v = arg(row)
        return v === null ? null : 0 - (v as number)
      }
    }
    case 'isnull': {
      const arg = sub(e.arg)
      const whenNull = e.negated ? 0 : 1
      return (row) => (arg(row) === null ? whenNull : 1 - whenNull)
    }
    case 'in': {
      const arg = sub(e.arg)
      const list = e.list.map(sub)
      const hit = e.negated ? 0 : 1
      return (row) => {
        const v = arg(row)
        if (v === null) return null
        let sawNull = false
        for (const item of list) {
          const w = item(row)
          if (w === null) sawNull = true
          else if (w === v) return hit
        }
        return sawNull ? null : 1 - hit
      }
    }
    case 'like': {
      const arg = sub(e.arg)
      const pattern = sub(e.pattern)
      const hit = e.negated ? 0 : 1
      let text: Value = null
      let regex = /(?:)/
      return (row) => {
        const v = arg(row)
        const p = pattern(row)
        if (v === null || p === null) return null
        if (p !== text) [text, regex] = [p, likeToRegex(String(p), e.escape)]
        return regex.test(String(v)) ? hit : 1 - hit
      }
    }
    case 'case': {
      const whens = e.whens.map((w) => [sub(w.when), sub(w.then)] as const)
      const otherwise = e.otherwise ? sub(e.otherwise) : () => null
      return (row) => {
        for (const [when, then] of whens) if (when(row)) return then(row)
        return otherwise(row)
      }
    }
    case 'cast': {
      const arg = sub(e.arg)
      return (row) => {
        const v = arg(row)
        return v === null ? null : castTo(v, e.type, e.arg.type)
      }
    }
    case 'func': {
      const args = e.args.map(sub)
      if (e.name === 'COALESCE') {
        return (row) => {
          for (const a of args) {
            const v = a(row)
            if (v !== null) return v
          }
          return null
        }
      }
      if (e.name === 'MIN' || e.name === 'MAX') {
        const smaller = e.name === 'MIN'
        return (row) => {
          const values = args.map((a) => a(row))
          return values.includes(null) ? null : values.reduce((a, b) => (b! < a! === smaller && b !== a ? b : a))
        }
      }
      const fn = FUNCTIONS[e.name]
      return (row) => {
        const values = args.map((a) => a(row))
        return values.includes(null) ? null : fn.run(values)
      }
    }
    case 'outer': {
      const box = params.get(e.id)
      if (!box) throw new Error(`${e.id} is only known while its outer query runs`)
      return () => box.value
    }
    case 'agg': case 'win': case 'sub': throw new Error(`"${e.kind}" expressions are computed by their own operators`)
  }
}

function castTo(v: Exclude<Value, null>, to: ColType, from: ColType): Value {
  if (to === 'TEXT') return from === 'REAL' && Number.isInteger(v) ? `${v}.0` : String(v)
  // Text turns into whatever number it starts with, or 0
  const n = typeof v === 'string' ? Number(/^\s*([+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?)/.exec(v)?.[1] ?? 0) : v
  return to === 'INTEGER' ? Math.trunc(n) + 0 : n
}

function compileBinary(e: Extract<Expr, { kind: 'bin' }>, sub: (x: Expr) => Compiled): Compiled {
  const l = sub(e.left)
  const r = sub(e.right)
  /** NULL in, NULL out. */
  const strict = (f: (a: any, b: any) => Value): Compiled => (row) => {
    const a = l(row)
    if (a === null) return null
    const b = r(row)
    return b === null ? null : f(a, b)
  }
  switch (e.op) {
    // Three-valued logic: FALSE AND NULL is FALSE, but TRUE AND NULL is NULL.
    case 'AND': return (row) => {
      const a = l(row)
      if (a === 0) return 0
      const b = r(row)
      return b === 0 ? 0 : a === null || b === null ? null : 1
    }
    case 'OR': return (row) => {
      const a = l(row)
      if (a !== null && a !== 0) return 1
      const b = r(row)
      return b !== null && b !== 0 ? 1 : a === null || b === null ? null : 0
    }
    case '=': return strict((a, b) => (a === b ? 1 : 0))
    // IS treats NULL as a value like any other, so it always knows the answer.
    case 'IS': return (row) => (l(row) === r(row) ? 1 : 0)
    case 'IS NOT': return (row) => (l(row) !== r(row) ? 1 : 0)
    case '<>': return strict((a, b) => (a !== b ? 1 : 0))
    case '<': return strict((a, b) => (a < b ? 1 : 0))
    case '<=': return strict((a, b) => (a <= b ? 1 : 0))
    case '>': return strict((a, b) => (a > b ? 1 : 0))
    case '>=': return strict((a, b) => (a >= b ? 1 : 0))
    case '+': return strict((a, b) => a + b)
    case '-': return strict((a, b) => a - b)
    case '*': return strict((a, b) => a * b)
    case '/': return e.type === 'INTEGER' ? strict((a, b) => (b === 0 ? null : Math.trunc(a / b) + 0)) : strict((a, b) => numeric(a / b))
    case '%': return strict((a, b) => (b === 0 ? null : (a % b) + 0))
    case '||': return strict((a, b) => String(a) + String(b))
  }
}

function likeToRegex(pattern: string, escape?: string) {
  const plain = (c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  let body = ''
  const chars = [...pattern]
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]
    if (c === escape && i + 1 < chars.length) body += plain(chars[++i])
    else body += c === '%' ? '[\\s\\S]*' : c === '_' ? '[\\s\\S]' : plain(c)
  }
  return new RegExp(`^${body}$`, 'i')
}
