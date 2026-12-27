import { SqlError } from './ast.ts'
import type { ColType, Expr, StoredType } from './ast.ts'
import { fromDotNet, unitOf } from './dates.ts'

/**
 * Every database has its own names for the same things. The parser hands each function call to `translate`,
 * which rewrites it in terms of what the engine has, so nothing after the parser has to know about them.
 */

const UNTYPED: ColType = 'NULL'
export const literal = (value: number | string | null, type: ColType): Expr => ({ kind: 'lit', value, type })
/** Shorthand for a CASE with one condition. */
export const caseWhen = (when: Expr, then: Expr, otherwise: Expr | null): Expr => ({ kind: 'case', whens: [{ when, then }], otherwise, type: UNTYPED })
export const call = (name: string, args: Expr[], pos?: number): Expr => ({ kind: 'func', name, args, type: UNTYPED, pos })
const text = (value: string) => literal(value, 'TEXT')
const whole = (value: number) => literal(value, 'INTEGER')

/** Functions that differ only in name. */
const RENAMED: Record<string, string> = {
  LEN: 'LENGTH', CHAR_LENGTH: 'LENGTH', CHARACTER_LENGTH: 'LENGTH', UCASE: 'UPPER', LCASE: 'LOWER', SUBSTRING: 'SUBSTR', MID: 'SUBSTR', BTRIM: 'TRIM',
  STRPOS: 'INSTR', REPLICATE: 'REPEAT', CHR: 'CHAR', ASCII: 'UNICODE', ORD: 'UNICODE', CEILING: 'CEIL', POW: 'POWER', TRUNCATE: 'TRUNC', TO_TIMESTAMP: 'TO_DATE',
  IFNULL: 'COALESCE', NVL: 'COALESCE', GREATEST: 'MAX', LEAST: 'MIN', DAYOFMONTH: 'DAY', WEEKOFYEAR: 'WEEK', EOMONTH: 'LAST_DAY',
}
/** Functions whose first two arguments are the other way round. */
const SWAPPED: Record<string, string> = { LOCATE: 'INSTR', CHARINDEX: 'INSTR', POSITION: 'INSTR' }

const NOW: Record<string, string> = {
  CURRENT_DATE: 'DATE', CURDATE: 'DATE', CURRENT_TIME: 'TIME', CURTIME: 'TIME',
  CURRENT_TIMESTAMP: 'DATETIME', LOCALTIMESTAMP: 'DATETIME', NOW: 'DATETIME', GETDATE: 'DATETIME', SYSDATE: 'DATETIME', SYSDATETIME: 'DATETIME', GETUTCDATE: 'DATETIME', UTC_TIMESTAMP: 'DATETIME',
}
/** CURRENT_DATE and its relatives, which work without brackets. */
export function today(word: string): Expr | null {
  const name = word.toUpperCase()
  return Object.hasOwn(NOW, name) && !['NOW', 'GETDATE', 'CURDATE', 'CURTIME', 'SYSDATETIME', 'GETUTCDATE'].includes(name) ? call(NOW[name], [text('now')]) : null
}

/** What to do instead, for things that other databases have and this one doesn't. */
const MISSING: Record<string, string> = {
  RANDOM: "RANDOM isn't here, because each plan would get a different answer and they couldn't be compared.",
  ARRAY_AGG: "There are no arrays here. GROUP_CONCAT(…) joins the values of a group into one text.",
  GENERATE_SERIES: "There's no GENERATE_SERIES. WITH RECURSIVE can count from one number to another.",
  UNNEST: 'There are no arrays here, so there is nothing for UNNEST to take apart.',
  AGE: "There's no AGE. TIMESTAMPDIFF(YEAR, born, CURRENT_DATE) counts full years between two dates.",
  INTERVAL: 'INTERVAL has to be added to a date or taken from one, as in placed_on + INTERVAL 7 DAY.',
  PERCENTILE_DISC: "There's no PERCENTILE_DISC. PERCENTILE_CONT works the same way, and takes a value between two rows where needed.",
  MODE: "There's no MODE. Group by the column, sort by COUNT(*) DESC and take the first row.",
}
for (const [name, same] of Object.entries({ RAND: 'RANDOM', NEWID: 'RANDOM', UUID: 'RANDOM', GEN_RANDOM_UUID: 'RANDOM', JSON_AGG: 'ARRAY_AGG', JSON_ARRAYAGG: 'ARRAY_AGG', COLLECT_LIST: 'ARRAY_AGG' })) MISSING[name] = MISSING[same].replace(same, name)
export function missing(name: string): string | null {
  if (Object.hasOwn(MISSING, name)) return MISSING[name]
  return /^JSON_|^JSONB_|^XML/.test(name) ? `${name} isn't supported. JSON and XML are plain text here.` : null
}

/** '7 days' or '1 year 2 months', as pairs of an amount and a unit. */
export function intervalOf(text: string, pos?: number): Expr {
  const parts = [...text.matchAll(/([+-]?\d+(?:\.\d+)?)\s*([a-z]+)/gi)]
  if (!parts.length) throw new SqlError("Write an interval as a number and a unit, such as INTERVAL '7 days'.", pos ?? null)
  return call('INTERVAL', parts.flatMap(([, n, by]) => [literal(Number(n), n.includes('.') ? 'REAL' : 'INTEGER'), unit(literal(by, 'TEXT'), pos)]), pos)
}

/** Reads DAY, 'day' or 'days' as a unit of time. */
export function unit(e: Expr, pos?: number): Expr {
  if (e.kind === 'cast') e = e.arg // PostgreSQL writes its views with 'month'::text
  const name = e.kind === 'col' && !e.table ? e.name : e.kind === 'lit' ? String(e.value) : ''
  const found = unitOf(name)
  if (!found) throw new SqlError(`Expected a unit of time such as DAY, MONTH or YEAR${name && `, not ${name}`}.`, pos ?? null)
  return text(found)
}

export const addTime = (to: Expr, amount: Expr, by: Expr, sign: 1 | -1, pos?: number): Expr => {
  const n: Expr = sign === 1 ? amount : amount.kind === 'lit' && typeof amount.value === 'number' ? { ...amount, value: 0 - amount.value } : { kind: 'neg', arg: amount, type: amount.type }
  return call('DATE_ADD', [to, n, by], pos)
}

export const isInterval = (e: Expr): e is Extract<Expr, { kind: 'func' }> => e.kind === 'func' && e.name === 'INTERVAL'
/** date + INTERVAL: the interval's arguments are pairs of an amount and a unit. */
export function shift(to: Expr, interval: Extract<Expr, { kind: 'func' }>, sign: 1 | -1): Expr {
  for (let i = 0; i < interval.args.length; i += 2) to = addTime(to, interval.args[i], interval.args[i + 1], sign, interval.pos)
  return to
}

/** Rewrites a call to a function that only other databases have. Returns null for everything else. */
export function translate(name: string, args: Expr[], pos: number): Expr | null {
  const need = (...counts: number[]) => {
    if (!counts.includes(args.length)) throw new SqlError(`${name} takes ${counts.join(' or ')} value${counts.at(-1) === 1 ? '' : 's'}, not ${args.length}.`, pos)
  }
  if (Object.hasOwn(NOW, name)) return call(NOW[name], [text('now')], pos)
  if (Object.hasOwn(SWAPPED, name)) {
    need(2)
    return call(SWAPPED[name], [args[1], args[0]], pos)
  }
  if (Object.hasOwn(RENAMED, name)) return call(RENAMED[name], args, pos)
  switch (name) {
    case 'IF': case 'IIF':
      need(2, 3)
      return caseWhen(args[0], args[1], args[2] ?? null)
    case 'ISNULL':
      need(1, 2)
      return args.length === 1 ? { kind: 'isnull', arg: args[0], negated: false, type: UNTYPED } : call('COALESCE', args, pos)
    case 'NVL2':
      need(3)
      return caseWhen({ kind: 'isnull', arg: args[0], negated: true, type: UNTYPED }, args[1], args[2])
    case 'NULLIF':
      need(2)
      return caseWhen({ kind: 'bin', op: '=', left: args[0], right: args[1], type: UNTYPED, pos }, literal(null, 'NULL'), args[0])
    case 'SPACE':
      need(1)
      return call('REPEAT', [text(' '), args[0]], pos)
    case 'STUFF': {
      need(4)
      const [s, at, n, by] = args
      const after: Expr = { kind: 'bin', op: '+', left: at, right: n, type: UNTYPED }
      return call('CONCAT', [call('LEFT', [s, { kind: 'bin', op: '-', left: at, right: whole(1), type: UNTYPED }]), by, call('SUBSTR', [s, after])], pos)
    }

    // Dates
    case 'DATE_PART': case 'DATEPART': case 'EXTRACT':
      need(2)
      return datePart(args[0], args[1], pos)
    case 'WEEKDAY': // Monday is 0 in MySQL
      need(1)
      return { kind: 'bin', op: '%', left: { kind: 'bin', op: '+', left: call('DAYOFWEEK', args, pos), right: whole(5), type: UNTYPED }, right: whole(7), type: UNTYPED }
    case 'MONTHNAME': case 'DAYNAME':
      need(1)
      return call('DATE_FORMAT', [args[0], text(name === 'DAYNAME' ? '%W' : '%M')], pos)
    case 'DATENAME': {
      need(2)
      const by = (unit(args[0], pos) as { value: string }).value
      return by === 'month' || by === 'dayofweek' ? call('DATE_FORMAT', [args[1], text(by === 'month' ? '%M' : '%W')], pos) : { kind: 'cast', arg: datePart(args[0], args[1], pos), type: 'TEXT' }
    }
    case 'FORMAT':
      if (args.length === 2 && args[1].type === 'INTEGER') return call('FORMAT_NUMBER', args, pos)
      if (args.length === 2 && args[1].kind === 'lit' && typeof args[1].value === 'string' && /[yMdHhs]/.test(args[1].value)) return call('TO_CHAR', [args[0], text(fromDotNet(args[1].value))], pos)
      throw new SqlError("FORMAT only works on dates here, as in FORMAT(placed_on, 'yyyy-MM'). To round a number, use ROUND.", pos)
    case 'DATE_TRUNC': case 'DATETRUNC':
      need(2)
      return call('DATE_TRUNC', [unit(args[0], pos), args[1]], pos)
    case 'DATEADD': case 'TIMESTAMPADD':
      need(3)
      return addTime(args[2], args[1], unit(args[0], pos), 1, pos)
    case 'DATE_ADD': case 'ADDDATE': case 'DATE_SUB': case 'SUBDATE': {
      const sign = name === 'DATE_ADD' || name === 'ADDDATE' ? 1 : -1
      if (args.length === 3) return addTime(args[0], args[1], unit(args[2], pos), sign, pos)
      need(2)
      return isInterval(args[1]) ? shift(args[0], args[1], sign) : addTime(args[0], args[1], text('day'), sign, pos)
    }
    case 'ADD_MONTHS':
      need(2)
      return addTime(args[0], args[1], text('month'), 1, pos)
    case 'DATEDIFF': // later first in MySQL, and with a unit and later last in SQL Server
      need(2, 3)
      return args.length === 2 ? call('DATEDIFF', [text('day'), args[1], args[0]], pos) : call('DATEDIFF', [unit(args[0], pos), args[1], args[2]], pos)
    case 'TIMESTAMPDIFF':
      need(3)
      return call('TIMESTAMPDIFF', [unit(args[0], pos), args[1], args[2]], pos)
  }
  return null
}

function datePart(which: Expr, from: Expr, pos: number): Expr {
  const name = which.kind === 'col' ? which.name : which.kind === 'lit' ? String(which.value).toLowerCase() : ''
  // PostgreSQL counts from Sunday as 0, or from Monday as 1. DAYOFWEEK starts with Sunday as 1.
  if (name === 'dow') return { kind: 'bin', op: '-', left: call('DAYOFWEEK', [from], pos), right: whole(1), type: UNTYPED }
  if (name === 'isodow') return { kind: 'bin', op: '+', left: { kind: 'bin', op: '%', left: { kind: 'bin', op: '+', left: call('DAYOFWEEK', [from], pos), right: whole(5), type: UNTYPED }, right: whole(7), type: UNTYPED }, right: whole(1), type: UNTYPED }
  return call((unit(which, pos) as { value: string }).value.toUpperCase(), [from], pos)
}

// ── types ──────────────────────────────────────────────────────────

const TYPES: Record<StoredType, string[]> = {
  INTEGER: 'INT INTEGER BIGINT SMALLINT TINYINT MEDIUMINT INT2 INT4 INT8 INT64 SIGNED UNSIGNED SERIAL BIGSERIAL SMALLSERIAL BOOL BOOLEAN BIT YEAR'.split(' '),
  REAL: 'REAL FLOAT DOUBLE DECIMAL NUMERIC DEC NUMBER MONEY SMALLMONEY FLOAT4 FLOAT8 FLOAT64'.split(' '),
  TEXT: 'TEXT VARCHAR CHAR NVARCHAR NCHAR VARCHAR2 NVARCHAR2 CHARACTER STRING CLOB TINYTEXT MEDIUMTEXT LONGTEXT NTEXT BPCHAR CITEXT ENUM UUID UNIQUEIDENTIFIER JSON JSONB XML DATE DATETIME DATETIME2 SMALLDATETIME TIMESTAMP TIMESTAMPTZ TIME INTERVAL'.split(' '),
}
const BY_NAME = new Map(Object.entries(TYPES).flatMap(([type, names]) => names.map((n) => [n, type as StoredType])))
/** How a type from another database is stored here. */
export const typeNamed = (name: string) => BY_NAME.get(name.toUpperCase())
/** The function that turns a value into this kind of date, if it is one. */
export const dateType = (name: string) => {
  const n = name.toUpperCase()
  return n === 'DATE' ? 'DATE' : n === 'TIME' ? 'TIME' : /^(SMALL)?DATETIME2?$|^TIMESTAMP/.test(n) ? 'DATETIME' : null
}
