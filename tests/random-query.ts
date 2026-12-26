/** Writes random but valid SQL over the Tiffin tables, using every feature the engine supports. */

interface Columns {
  ints: string[]
  /** Any number, whole or not. */
  reals: string[]
  texts: string[]
}
/** Something with columns that a query can read from. */
interface Source extends Columns {
  alias: string
  /** The base table, if it is one. Only those have known links and an id. */
  table?: string
}

const TABLES: Record<string, Columns> = {
  customers: { ints: ['id', 'is_gold'], reals: [], texts: ['name', 'city', 'joined_on'] },
  restaurants: { ints: ['id'], reals: ['rating'], texts: ['name', 'cuisine', 'city'] },
  riders: { ints: ['id'], reals: [], texts: ['name', 'city', 'vehicle'] },
  orders: { ints: ['id', 'customer_id', 'restaurant_id', 'rider_id', 'amount'], reals: [], texts: ['placed_on', 'status'] },
  order_items: { ints: ['id', 'order_id', 'quantity', 'price'], reals: [], texts: ['dish'] },
}
/** Columns that naturally join. */
const LINKS: [string, string][] = [
  ['customers.id', 'orders.customer_id'], ['restaurants.id', 'orders.restaurant_id'], ['riders.id', 'orders.rider_id'],
  ['orders.id', 'order_items.order_id'], ['customers.city', 'restaurants.city'], ['customers.city', 'riders.city'], ['restaurants.city', 'riders.city'],
]
const BOTH_WAYS = LINKS.flatMap(([a, b]) => [[a, b], [b, a]] as [string, string][])
const VALUES = ['Hyderabad', 'Mumbai', 'Jamshedpur', 'Biryani', 'Street', 'bike', 'cycle', 'delivered', 'cancelled', '2026-02-10', '2026-06-15', '2024-01-01', 'Aarav Rao', 'Samosa', 'Raita', '']
const TEXT_VALUES: Record<string, string[]> = {
  city: ['Hyderabad', 'Mumbai', 'Jamshedpur', 'Atlantis'], cuisine: ['Biryani', 'Street'], vehicle: ['bike', 'cycle'],
  status: ['delivered', 'cancelled', 'refunded'], placed_on: ['2026-02-10', '2026-06-15', '2026-11-30'], joined_on: ['2024-01-01', '2025-06-01'],
  name: ['Aarav Rao', 'Meera Khan', 'Saffron House'], dish: ['Samosa', 'Raita', 'Chicken biryani'],
}

export interface RandomQuery {
  sql: string
  /** Output positions of the ORDER BY keys, in order. */
  sortedBy: number[]
  /** The rows are fully determined, including their order. */
  exact: boolean
  /** LIMIT without a full ORDER BY: any of these rows are a right answer. */
  unlimited: string | null
}

/** A SELECT without ORDER BY or LIMIT, and the kind of each column: i(nteger), r(eal), t(ext) or b(oolean). */
interface Body {
  sql: string
  kinds: string
}

export function randomQuery(next: () => number): RandomQuery {
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1))
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]
  const chance = (p: number) => next() < p
  let aliases = 0
  let recursive = false
  const fresh = (prefix: string) => `${prefix}${aliases++}`

  const base = (table: string): Source => ({ alias: fresh('t'), table, ...TABLES[table] })

  function column(kind: keyof Columns, scope: Source[]): string | null {
    const all = scope.flatMap((s) => s[kind].map((c) => `${s.alias}.${c}`))
    return all.length ? pick(all) : null
  }

  // ── expressions ──────────────────────────────────────────────────

  function whole(scope: Source[]): string {
    return column('ints', scope) ?? String(int(0, 9))
  }
  function number(depth: number, scope: Source[], nest = 0): string {
    const r = next()
    if (nest > 0 && r < 0.12) return scalarSubquery(scope, nest - 1)
    if (depth <= 0 || r < 0.45) return (chance(0.25) && column('reals', scope)) || whole(scope)
    if (r < 0.6) return String(pick([0, 1, 2, 3, 5, 10, 50, 100, 250, 500, -1]))
    if (r < 0.68) return `${int(0, 5)}.${pick(['0', '25', '5'])}`
    if (r < 0.82) return `(${number(depth - 1, scope)} ${pick(['+', '-', '*'])} ${number(depth - 1, scope)})`
    if (r < 0.88) return `${whole(scope)} ${pick(['/', '%'])} ${pick(['2', '3', '7', '0'])}`
    if (r < 0.91) return `ABS(${number(depth - 1, scope)})`
    if (r < 0.94) return `LENGTH(${text(0, scope)})`
    if (r < 0.95) return `NULLIF(${whole(scope)}, ${int(0, 3)})`
    if (r < 0.965) return `${pick(['MIN', 'MAX'])}(${whole(scope)}, ${number(depth - 1, scope)})`
    if (r < 0.97) return pick([`CAST(${text(0, scope)} AS INTEGER)`, `INSTR(${text(0, scope)}, 'a')`, `SIGN(${number(0, scope)})`, `FLOOR(${number(0, scope)})`])
    if (r < 0.98) return `-${whole(scope)}`
    return `CASE WHEN ${predicate(depth - 1, scope)} THEN ${whole(scope)} ELSE ${pick(['0', 'NULL', '1'])} END`
  }
  function text(depth: number, scope: Source[]): string {
    const col = column('texts', scope) ?? `'${pick(VALUES)}'`
    const r = next()
    if (depth <= 0 || r < 0.6) return col
    if (r < 0.72) return `${pick(['UPPER', 'LOWER', 'TRIM'])}(${col})`
    if (r < 0.88) return `SUBSTR(${col}, ${pick(['1, 4', '1, 7', '-3', '2, 2', '0, 3'])})`
    if (r < 0.9) return `REPLACE(${col}, 'a', 'o')`
    if (r < 0.92) return pick([`DATE(${col}, '+1 month')`, `STRFTIME('%Y-%W', ${col})`, `DATE(${col}, 'start of month', '-1 day')`, `CAST(${whole(scope)} AS TEXT)`])
    if (r < 0.95) return `IFNULL(${col}, 'none')`
    return `${col} || '-' || ${whole(scope)}`
  }
  function textValue(col: string) {
    return `'${pick(TEXT_VALUES[col.split('.')[1]] ?? VALUES)}'`
  }
  /** `nest` is how many more levels of subquery may be opened. */
  function predicate(depth: number, scope: Source[], nest = 0): string {
    const r = next()
    if (nest > 0 && r < 0.3) return subqueryTest(scope, nest - 1)
    if (depth > 0 && r < 0.45) {
      const [a, b] = [predicate(depth - 1, scope, nest), predicate(depth - 1, scope, nest)]
      return chance(0.6) ? `${a} AND ${b}` : `(${a} OR ${b})`
    }
    if (depth > 0 && r < 0.52) return `NOT (${predicate(depth - 1, scope)}${chance(0.5) ? ` ${pick(['AND', 'OR'])} ${predicate(depth - 1, scope)}` : ''})`
    const compare = pick(['=', '<>', '<', '<=', '>', '>=', '='])
    const col = column('texts', scope)
    if (r < 0.62 && col) return `${col} ${compare} ${textValue(col)}`
    if (r < 0.67) {
      const lo = int(0, 300)
      return `${whole(scope)} ${chance(0.2) ? 'NOT ' : ''}BETWEEN ${lo} AND ${lo + int(0, 300)}`
    }
    if (r < 0.71 && col) return `${col} ${chance(0.3) ? 'NOT ' : ''}IN (${textValue(col)}, ${textValue(col)}${chance(0.15) ? ', NULL' : ''})`
    if (r < 0.75) return `${whole(scope)} ${chance(0.2) ? 'NOT ' : ''}IN (${int(1, 9)}, ${int(1, 30)}, ${int(1, 60)}${chance(0.15) ? ', NULL' : ''})`
    if (r < 0.8 && col) return `${col} ${chance(0.3) ? 'NOT ' : ''}LIKE '${pick(['%a%', 'A%', '%i', '_e%', 'biryani', '2026-0%'])}'`
    if (r < 0.85) return `${chance(0.5) || !col ? whole(scope) : col} IS ${chance(0.5) ? 'NOT ' : ''}NULL`
    if (r < 0.86) return `${whole(scope)} IS ${pick(['', 'NOT ', 'DISTINCT FROM ', 'NOT DISTINCT FROM '])}${pick([whole(scope), '5', 'NULL'])}`
    if (r < 0.87) return pick(['1 = 1', '1 = 0', 'NULL = 1', '2 * 3 > 5'])
    if (r < 0.9) return `${pick([5, 100, 400])} ${compare} ${whole(scope)}`
    if (r < 0.93) return `COALESCE(${whole(scope)}, 0) ${compare} ${int(0, 40)}`
    return `${number(1, scope)} ${compare} ${number(1, scope)}`
  }

  // ── subqueries in expressions ────────────────────────────────────

  /** A table for a subquery, and usually a condition that ties it to the row outside. */
  function related(scope: Source[], correlated: boolean): { source: Source; tie: string | null } {
    const outside = scope.filter((s) => s.table)
    const links = BOTH_WAYS.filter(([a]) => outside.some((s) => s.table === a.split('.')[0]))
    if (!correlated || !links.length) return { source: base(pick(Object.keys(TABLES))), tie: null }
    const [theirs, mine] = pick(links)
    const [table, col] = mine.split('.')
    const partner = pick(outside.filter((s) => s.table === theirs.split('.')[0]))
    const source = base(table)
    const [a, b] = [`${source.alias}.${col}`, `${partner.alias}.${theirs.split('.')[1]}`]
    const op = chance(0.12) ? pick(['<', '>=', '<>']) : '='
    return { source, tie: chance(0.5) ? `${a} ${op} ${b}` : `${b} ${op} ${a}` }
  }
  function inside(source: Source, tie: string | null, scope: Source[], nest: number): string {
    const more = chance(0.5) ? [predicate(1, chance(0.15) ? [source, ...scope] : [source], nest)] : []
    const all = [...(tie ? [tie] : []), ...more]
    const join = chance(0.2) ? pick(BOTH_WAYS.filter(([a]) => a.split('.')[0] === source.table)) : null
    let from = `${source.table} ${source.alias}`
    if (join) {
      const other = base(join[1].split('.')[0])
      from += ` ${pick(['JOIN', 'LEFT JOIN'])} ${other.table} ${other.alias} ON ${source.alias}.${join[0].split('.')[1]} = ${other.alias}.${join[1].split('.')[1]}${chance(0.4) ? ` AND ${predicate(0, chance(0.5) ? [other, ...scope] : [other])}` : ''}`
    }
    return `FROM ${from}${all.length ? ` WHERE ${all.join(' AND ')}` : ''}`
  }
  function subqueryTest(scope: Source[], nest: number): string {
    const not = chance(0.4) ? 'NOT ' : ''
    if (chance(0.5)) {
      const { source, tie } = related(scope, chance(0.9))
      return `${not}EXISTS (SELECT ${pick(['1', '*', `${source.alias}.id`])} ${inside(source, tie, scope, nest)})`
    }
    const { source, tie } = related(scope, chance(0.3))
    const link = BOTH_WAYS.filter(([a, b]) => scope.some((s) => s.table === a.split('.')[0]) && b.split('.')[0] === source.table)
    if (link.length && chance(0.7)) {
      const [mine, theirs] = pick(link)
      const outside = pick(scope.filter((s) => s.table === mine.split('.')[0]))
      const col = `${source.alias}.${theirs.split('.')[1]}`
      const from = inside(source, tie, scope, nest)
      const safe = not && chance(0.6) ? `${from}${from.includes(' WHERE ') ? ' AND' : ' WHERE'} ${col} IS NOT NULL` : from
      // An AND added after an OR would bind to its last part, so wrap only when that can't happen.
      return `${outside.alias}.${mine.split('.')[1]} ${not}IN (SELECT ${chance(0.2) ? 'DISTINCT ' : ''}${col} ${safe})`
    }
    if (chance(0.3)) {
      const group = whole([source])
      return `${whole(scope)} ${not}IN (SELECT ${pick(['MAX', 'MIN', 'COUNT'])}(${whole([source])}) ${inside(source, null, scope, 0)} GROUP BY ${group})`
    }
    return `${whole(scope)} ${not}IN (SELECT ${whole([source])} ${inside(source, tie, scope, nest)})`
  }
  function scalarSubquery(scope: Source[], nest: number): string {
    const { source, tie } = related(scope, chance(0.8))
    const value = pick(['COUNT(*)', `COUNT(${whole([source])})`, `SUM(${whole([source])})`, `MAX(${number(1, [source])})`, `AVG(${whole([source])})`, `COALESCE(SUM(${whole([source])}), 0)`, `COUNT(DISTINCT ${whole([source])}) + 1`])
    return `(SELECT ${value} ${inside(source, tie, scope, nest)})`
  }

  // ── FROM ─────────────────────────────────────────────────────────

  const letters: Record<string, keyof Columns> = { i: 'ints', r: 'reals', t: 'texts' }
  /** A subquery in FROM: a small SELECT, sometimes with DISTINCT, LIMIT or UNION around it. */
  function derived(nest: number): { source: Source; sql: string } {
    const alias = fresh('t')
    if (chance(0.12)) return { source: { alias, ints: ['column1'], reals: ['column3'], texts: ['column2'] }, sql: `VALUES (1, 'Mumbai', 2.5), (${int(2, 9)}, NULL, -1), (NULL, 'bike', ${int(1, 99)})` }
    if (chance(0.14)) return { source: { alias, ints: ['c0', 'c1'], reals: [], texts: ['c2'] }, sql: loop() }
    let { sql, kinds } = body(nest, 2)
    if (chance(0.2)) {
      const other = body(0, 1, kinds)
      sql = `${sql} ${pick(['UNION ALL', 'UNION', 'INTERSECT', 'EXCEPT'])} ${other.sql}`
    }
    if (chance(0.15)) sql += ` ORDER BY ${[...kinds].map((_, i) => i + 1).join(', ')} LIMIT ${int(1, 20)}`
    const source: Source = { alias, ints: [], reals: [], texts: [] }
    ;[...kinds].forEach((k, i) => source[letters[k]]?.push(`c${i}`))
    return { source, sql }
  }

  const commons: string[] = []
  /** A recursive query that's sure to end: a counter, sometimes walking along a table as it goes. */
  function loop(): string {
    const name = fresh('w')
    const end = int(2, 8)
    const all = chance(0.6) ? ' ALL' : ''
    const step = chance(0.5)
      ? `SELECT c0 + 1, c1 * 2 - 1, c2 || 'x' FROM ${name} WHERE c0 < ${end}`
      : `SELECT r.c0 + 1, o.amount, ${pick(['o.status', 'r.c2'])} FROM ${name} r ${pick(['JOIN', 'LEFT JOIN'])} orders o ON o.id = r.c0 * ${int(1, 5)} WHERE r.c0 < ${end}`
    commons.push(`${name}(c0, c1, c2) AS (SELECT ${int(0, 2)}, ${int(1, 5)}, 'a' UNION${all} ${step})`)
    recursive = true
    return `SELECT c0, c1, c2 FROM ${name}`
  }
  /** `merged` lists columns joined with USING, which can be used without a table name. */
  function from(nest: number, most: number): { sql: string; scope: Source[]; merged: string[] } {
    const scope: Source[] = []
    const add = (): { sql: string; source: Source } => {
      if (nest > 0 && chance(0.18)) {
        const d = derived(nest - 1)
        if (chance(0.3)) {
          const name = fresh('w')
          commons.push(`${name} AS (${d.sql})`)
          return { sql: `${name} ${d.source.alias}`, source: d.source }
        }
        return { sql: `(${d.sql}) ${d.source.alias}`, source: d.source }
      }
      const source = base(pick(Object.keys(TABLES)))
      return { sql: `${source.table} ${source.alias}`, source }
    }
    const merged = new Set<string>()
    const first = add()
    scope.push(first.source)
    let sql = first.sql
    const count = Math.min(most, pick([1, 1, 2, 2, 2, 3, 3, 4]))
    for (let i = 1; i < count; i++) {
      const links = BOTH_WAYS.filter(([a]) => scope.some((s) => s.table === a.split('.')[0]))
      const style = next()
      let link: string | null = null
      let added: { sql: string; source: Source }
      if (links.length && chance(0.85)) {
        const [mine, theirs] = pick(links)
        const partner = pick(scope.filter((s) => s.table === mine.split('.')[0]))
        const source = base(theirs.split('.')[0])
        added = { sql: `${source.table} ${source.alias}`, source }
        link = `${partner.alias}.${mine.split('.')[1]} = ${source.alias}.${theirs.split('.')[1]}`
      } else {
        added = add()
        link = `${whole(scope)} = ${whole([added.source])}`
      }
      scope.push(added.source)
      const extra = chance(0.25) ? ` AND ${predicate(1, chance(0.5) ? [added.source] : scope, chance(0.4) ? Math.min(1, nest) : 0)}` : ''
      // USING only when the column is on both sides exactly once, as SQL requires
      const names = (s: Source) => [...s.ints, ...s.reals, ...s.texts]
      const both = !scope.every((s) => s.table) ? [] : names(added.source).filter((c) => scope.slice(0, -1).filter((s) => names(s).includes(c)).length === 1)
      if (both.length && !merged.size && chance(0.15)) {
        const column = pick(both)
        merged.add(column)
        sql += ` ${pick(['', 'LEFT ', 'RIGHT ', 'FULL '])}JOIN ${added.sql} USING (${column})`
        continue
      }
      if (style < 0.22) sql += ` LEFT JOIN ${added.sql} ON ${link}${extra}`
      else if (style < 0.3) sql += ` RIGHT JOIN ${added.sql} ON ${link}${extra}`
      else if (style < 0.38) sql += ` FULL JOIN ${added.sql} ON ${link}${extra}`
      else if (style < 0.42 && i === 1) sql += ` CROSS JOIN ${added.sql}`
      else if (style < 0.47) sql += ` JOIN ${added.sql} ON ${predicate(0, scope)}`
      else sql += ` JOIN ${added.sql} ON ${link}${extra}`
    }
    // A later table with the same column makes the plain name ambiguous again.
    const plain = [...merged].filter((c) => scope.filter((s) => [...s.ints, ...s.reals, ...s.texts].includes(c)).length === 2)
    return { sql, scope, merged: plain }
  }

  // ── SELECT ───────────────────────────────────────────────────────

  function window(partition: string, total: string, some: string, value: string, numeric: string): string {
    const by = chance(0.6) ? `PARTITION BY ${partition} ` : ''
    // Functions that tell tied rows apart need an order without ties, or two right answers could differ.
    const exactly = pick(['ROW_NUMBER()', `LAG(${value})`, `LEAD(${value}, 2, 0)`, 'NTILE(3)', `FIRST_VALUE(${value})`, `LAST_VALUE(${value})`, `NTH_VALUE(${value}, 2)`, 'SUM', 'AVG', 'MIN', 'COUNT'])
    if (chance(0.5)) {
      if (exactly.includes('(')) return `${exactly} OVER (${by}ORDER BY ${total})`
      const frame = pick(['ROWS BETWEEN 2 PRECEDING AND CURRENT ROW', 'ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING', 'ROWS UNBOUNDED PRECEDING', 'ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING', 'ROWS BETWEEN 3 PRECEDING AND 2 PRECEDING', 'GROUPS BETWEEN 1 PRECEDING AND 2 FOLLOWING'])
      return `${exactly}(${value}) OVER (${by}ORDER BY ${total} ${frame})`
    }
    const order = `ORDER BY ${some}${chance(0.4) ? ' DESC' : ''}${chance(0.15) ? pick([' NULLS FIRST', ' NULLS LAST']) : ''}`
    if (chance(0.3)) {
      const edges = pick(['BETWEEN 5 PRECEDING AND 3 FOLLOWING', 'BETWEEN 40 PRECEDING AND 10 PRECEDING', 'BETWEEN 1.5 FOLLOWING AND 30 FOLLOWING', 'BETWEEN UNBOUNDED PRECEDING AND 2 FOLLOWING', 'BETWEEN CURRENT ROW AND 100 FOLLOWING'])
      return `${pick(['SUM', 'COUNT', 'MAX'])}(${value}) OVER (${by}ORDER BY ${numeric}${chance(0.4) ? ' DESC' : ''} RANGE ${edges})`
    }
    if (chance(0.25)) return pick([`SUM(${value}) OVER (${by}${order} GROUPS BETWEEN 1 PRECEDING AND CURRENT ROW)`, `COUNT(*) OVER (${by}${order} GROUPS BETWEEN 2 PRECEDING AND 1 PRECEDING)`, `PERCENT_RANK() OVER (${by}${order})`, `CUME_DIST() OVER (${by}${order})`])
    return pick([`RANK() OVER (${by}${order})`, `DENSE_RANK() OVER (${by}${order})`, `SUM(${value}) OVER (${by}${order})`, `COUNT(*) OVER (${by}${order})`, `MAX(${value}) OVER (${by})`, `SUM(${value}) OVER (${by})`])
  }

  /** One SELECT. `wanted` fixes the kinds of its columns, for the second half of a UNION. */
  function body(nest: number, most: number, wanted?: string): Body {
    const { sql: tables, scope, merged } = from(nest, most)
    const plain = { i: merged.filter((c) => !(c in TEXT_VALUES) && c !== 'rating'), t: merged.filter((c) => c in TEXT_VALUES) }
    const where = chance(0.7) ? ` WHERE ${predicate(2, scope, nest)}` : ''
    const items: string[] = []
    let kinds = ''
    let group = ''
    let having = ''
    const make: Record<string, (depth: number) => string> = { i: () => (plain.i.length && chance(0.4) ? pick(plain.i) : whole(scope)), r: (d) => number(d, scope, nest), t: (d) => (plain.t.length && chance(0.4) ? pick(plain.t) : text(d, scope)), b: () => predicate(0, scope, nest) }

    if (chance(0.35)) {
      const aggregates: Record<string, () => string> = {
        i: () => pick(['COUNT(*)', `COUNT(${chance(0.5) ? 'DISTINCT ' : ''}${chance(0.5) ? whole(scope) : text(0, scope)})`, `MAX(${whole(scope)})`, `SUM(${chance(0.2) ? 'DISTINCT ' : ''}${whole(scope)})`, `COUNT(*) FILTER (WHERE ${predicate(0, scope)})`, `SUM(${whole(scope)}) FILTER (WHERE ${predicate(0, scope)})`]),
        r: () => `${pick(['SUM', 'AVG', 'MIN', 'MAX'])}(${number(1, scope)})`,
        t: () => {
          const col = text(0, scope)
          return chance(0.25) ? `GROUP_CONCAT(${col}, ${pick(["', '", "'-'"])} ORDER BY ${col}${chance(0.5) ? ' DESC' : ''})` : `${pick(['MIN', 'MAX'])}(${col})`
        },
        b: () => `COUNT(*) > ${int(1, 5)}`,
      }
      const shape = wanted ?? Array.from({ length: int(1, 4) }, () => pick(['i', 'i', 'r', 't'])).join('')
      const keys: string[] = []
      const keyCount = pick([0, 1, 1, 1, 2])
      for (const kind of shape) {
        const isKey = keys.length < keyCount && kind !== 'r' && chance(0.7)
        const item = isKey ? (kind === 't' && chance(0.7) ? text(1, scope) : make[kind](0)) : aggregates[kind]()
        if (isKey) keys.push(item)
        items.push(item)
        kinds += kind
      }
      const usable = keys.filter((k) => /[a-z]/i.test(k) && !/^'/.test(k))
      if (usable.length) group = ` GROUP BY ${usable.join(', ')}`
      // Without a key every item has to be an aggregate, so replace any constant that slipped in.
      if (!usable.length) items.forEach((item, i) => { if (keys.includes(item)) items[i] = aggregates[kinds[i]]() })
      const kept = usable.find((k) => /^t\d+\.\w+$/.test(k))
      if (chance(0.06)) having = ` HAVING ${pick(['1 = 0', 'NULL = 1', '1 = 1'])}`
      else if (chance(0.3)) {
        having = kept && chance(0.4) ? ` HAVING ${kept} IS NOT NULL` : ` HAVING COUNT(*) ${pick(['>', '<', '>='])} ${int(1, 6)}`
      }
      if (having && !items.some((x) => /^(COUNT|SUM|AVG|MIN|MAX|GROUP_CONCAT)\(/.test(x)) && !group) having = ''
      if (!wanted && usable.length && chance(0.2)) {
        items.push(window(pick(usable), usable.join(', '), pick(['COUNT(*)', ...usable]), 'COUNT(*)', 'COUNT(*)'))
        kinds += 'r'
      }
    } else {
      const shape = wanted ?? Array.from({ length: int(1, 4) }, () => pick(['i', 'i', 'r', 'r', 'r', 'r', 't', 't', 't', 't', 't', 'b'])).join('')
      for (const kind of shape) {
        items.push(make[kind](1))
        kinds += kind
      }
      // With every table's id in the order, the only rows that can tie are identical ones.
      if (!wanted && scope.every((s) => s.table) && chance(0.22)) {
        items.push(window(text(0, scope), scope.map((s) => `${s.alias}.id`).join(', '), chance(0.5) ? whole(scope) : text(0, scope), whole(scope), whole(scope)))
        kinds += 'r'
      }
    }
    const distinct = chance(0.15) ? 'DISTINCT ' : ''
    return { sql: `SELECT ${distinct}${items.map((x, i) => `${x} AS c${i}`).join(', ')} FROM ${tables}${where}${group}${having}`, kinds }
  }

  // ── the whole query ──────────────────────────────────────────────

  if (chance(0.08)) {
    // Sorting by a plain column, which an index might already have in order
    const { sql: tables, scope } = from(1, 3)
    const by = chance(0.6) ? whole(scope) : (column('texts', scope) ?? whole(scope))
    const extra = chance(0.6) ? ` WHERE ${predicate(1, scope, 1)}` : ''
    const all = `${commons.length ? `WITH ${recursive ? 'RECURSIVE ' : ''}${commons.join(', ')} ` : ''}SELECT ${by} AS c0, ${text(0, scope)} AS c1 FROM ${tables}${extra}`
    const sorted = `${all} ORDER BY c0${chance(0.5) ? ' DESC' : ''}`
    const cut = chance(0.7)
    return { sql: cut ? `${sorted} LIMIT ${int(1, 8)}${chance(0.3) ? ` OFFSET ${int(1, 5)}` : ''}` : sorted, sortedBy: [0], exact: false, unlimited: cut ? all : null }
  }
  const nest = pick([0, 0, 1, 1, 2])
  let { sql, kinds } = body(nest, 4)
  if (chance(0.12)) {
    for (let n = int(1, 2); n > 0; n--) sql += ` ${pick(['UNION', 'UNION ALL', 'INTERSECT', 'EXCEPT'])} ${body(0, 2, kinds).sql}`
  }
  if (commons.length) sql = `WITH ${recursive ? 'RECURSIVE ' : ''}${commons.join(', ')} ${sql}`

  const columns = [...kinds].map((_, i) => i)
  const directions = columns.map(() => (chance(0.4) ? ' DESC' : '') + (chance(0.12) ? pick([' NULLS FIRST', ' NULLS LAST']) : ''))
  const order = (positions: number[]) => ` ORDER BY ${positions.map((i) => (chance(0.5) ? `c${i}` : String(i + 1)) + directions[i]).join(', ')}`
  const positions = columns.sort(() => next() - 0.5)
  const limit = () => ` LIMIT ${pick([0, 1, 3, 10, 50])}${chance(0.3) ? ` OFFSET ${int(0, 12)}` : ''}`

  const r = next()
  if (r < 0.3) return { sql, sortedBy: [], exact: false, unlimited: null }
  if (r < 0.36) return { sql: sql + limit(), sortedBy: [], exact: false, unlimited: sql }
  const some = positions.slice(0, int(1, Math.min(2, positions.length)))
  if (r < 0.5) return { sql: sql + order(some), sortedBy: some, exact: false, unlimited: null }
  // Ties can fall on either side of the LIMIT, but the sort keys of the rows that come out are fixed.
  if (r < 0.7) return { sql: sql + order(some) + limit(), sortedBy: some, exact: false, unlimited: sql }
  // Sorting by every output column leaves only identical rows tied, so LIMIT has one right answer.
  return { sql: sql + order(positions) + limit(), sortedBy: positions, exact: true, unlimited: null }
}
