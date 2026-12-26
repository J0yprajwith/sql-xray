/** Writes random but valid SQL over the Tiffin tables, using every feature the engine supports. */

const TABLES: Record<string, { ints: string[]; reals: string[]; texts: string[] }> = {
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
  /** LIMIT without a full ORDER BY: any matching rows are a right answer. */
  unlimited: string | null
}

export function randomQuery(next: () => number): RandomQuery {
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1))
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]
  const chance = (p: number) => next() < p

  // FROM: 1 to 4 tables, usually linked by a key
  const used: { table: string; alias: string }[] = []
  let from = ''
  const count = pick([1, 1, 2, 2, 2, 3, 3, 4])
  for (let i = 0; i < count; i++) {
    const options: [string, string][] = LINKS.flatMap(([a, b]) => [[a, b], [b, a]] as [string, string][]).filter(([a]) => used.some((u) => u.table === a.split('.')[0]))
    const alias = `t${i}`
    if (!used.length || !options.length) {
      used.push({ table: pick(Object.keys(TABLES)), alias })
      from = `${used[0].table} ${alias}`
      continue
    }
    const [mine, theirs] = pick(options)
    const [table, column] = theirs.split('.')
    const partner = pick(used.filter((u) => u.table === mine.split('.')[0]))
    const link = `${partner.alias}.${mine.split('.')[1]} = ${alias}.${column}`
    used.push({ table, alias })
    const extra = chance(0.25) ? ` AND ${predicate(1, chance(0.5) ? [used.at(-1)!] : used)}` : ''
    const style = next()
    if (style < 0.3) from += ` LEFT JOIN ${table} ${alias} ON ${link}${extra}`
    else if (style < 0.36 && i === 1) from += ` CROSS JOIN ${table} ${alias}`
    else if (style < 0.42) from += ` JOIN ${table} ${alias} ON ${predicate(0, used)}`
    else from += ` JOIN ${table} ${alias} ON ${link}${extra}`
  }

  function column(kind: 'ints' | 'reals' | 'texts', scope = used): string | null {
    const all = scope.flatMap((u) => TABLES[u.table][kind].map((c) => `${u.alias}.${c}`))
    return all.length ? pick(all) : null
  }
  function number(depth: number, scope = used): string {
    const r = next()
    if (depth <= 0 || r < 0.45) return (chance(0.2) && column('reals', scope)) || column('ints', scope)!
    if (r < 0.6) return String(pick([0, 1, 2, 3, 5, 10, 50, 100, 250, 500, -1]))
    if (r < 0.68) return `${int(0, 5)}.${pick(['0', '25', '5'])}`
    if (r < 0.82) return `(${number(depth - 1, scope)} ${pick(['+', '-', '*'])} ${number(depth - 1, scope)})`
    if (r < 0.88) return `${column('ints', scope)} ${pick(['/', '%'])} ${pick(['2', '3', '7', '0'])}`
    if (r < 0.92) return `ABS(${number(depth - 1, scope)})`
    if (r < 0.95) return `LENGTH(${text(0, scope)})`
    if (r < 0.98) return `-${column('ints', scope)}`
    return `CASE WHEN ${predicate(depth - 1, scope)} THEN ${column('ints', scope)} ELSE ${pick(['0', 'NULL', '1'])} END`
  }
  function text(depth: number, scope = used): string {
    const col = column('texts', scope)!
    const r = next()
    if (depth <= 0 || r < 0.6) return col
    if (r < 0.75) return `${pick(['UPPER', 'LOWER'])}(${col})`
    if (r < 0.9) return `SUBSTR(${col}, ${pick(['1, 4', '1, 7', '-3', '2, 2', '0, 3'])})`
    return `${col} || '-' || ${column('ints', scope)}`
  }
  function textValue(col: string) {
    return `'${pick(TEXT_VALUES[col.split('.')[1]])}'`
  }
  function predicate(depth: number, scope = used): string {
    const r = next()
    if (depth > 0 && r < 0.35) {
      const [a, b] = [predicate(depth - 1, scope), predicate(depth - 1, scope)]
      return chance(0.6) ? `${a} AND ${b}` : `(${a} OR ${b})`
    }
    if (depth > 0 && r < 0.44) return `NOT (${predicate(depth - 1, scope)}${chance(0.5) ? ` ${pick(['AND', 'OR'])} ${predicate(depth - 1, scope)}` : ''})`
    const compare = pick(['=', '<>', '<', '<=', '>', '>=', '='])
    if (r < 0.55) {
      const col = column('texts', scope)!
      return `${col} ${compare} ${textValue(col)}`
    }
    if (r < 0.62) {
      const col = column('ints', scope)!
      const lo = int(0, 300)
      return `${col} ${chance(0.2) ? 'NOT ' : ''}BETWEEN ${lo} AND ${lo + int(0, 300)}`
    }
    if (r < 0.69) {
      const col = column('texts', scope)!
      return `${col} ${chance(0.3) ? 'NOT ' : ''}IN (${textValue(col)}, ${textValue(col)}${chance(0.15) ? ', NULL' : ''})`
    }
    if (r < 0.76) return `${column('texts', scope)} ${chance(0.3) ? 'NOT ' : ''}LIKE '${pick(['%a%', 'A%', '%i', '_e%', 'biryani', '2026-0%'])}'`
    if (r < 0.82) return `${chance(0.5) ? column('ints', scope) : column('texts', scope)} IS ${chance(0.5) ? 'NOT ' : ''}NULL`
    if (r < 0.84) return pick(['1 = 1', '1 = 0', 'NULL = 1', '2 * 3 > 5'])
    if (r < 0.87) return `${pick([5, 100, 400])} ${compare} ${column('ints', scope)}`
    if (r < 0.9) return `COALESCE(${column('ints', scope)}, 0) ${compare} ${int(0, 40)}`
    return `${number(1, scope)} ${compare} ${number(1, scope)}`
  }

  const where = chance(0.7) ? ` WHERE ${predicate(2)}` : ''
  let items: string[] = []
  let group = ''
  let having = ''
  const grouped = chance(0.35)
  if (grouped) {
    const keys = Array.from({ length: pick([0, 1, 1, 1, 2]) }, () => (chance(0.75) ? text(1) : column('ints')!))
    const aggregate = () => {
      const r = next()
      if (r < 0.3) return 'COUNT(*)'
      if (r < 0.45) return `COUNT(${chance(0.5) ? 'DISTINCT ' : ''}${chance(0.5) ? column('ints') : column('texts')})`
      if (r < 0.6) return `${pick(['MIN', 'MAX'])}(${text(0)})`
      return `${pick(['SUM', 'AVG', 'MIN', 'MAX', 'SUM'])}(${chance(0.1) ? 'DISTINCT ' : ''}${number(1)})`
    }
    items = [...keys, ...Array.from({ length: int(keys.length ? 0 : 1, 3) }, aggregate)]
    if (keys.length) group = ` GROUP BY ${keys.join(', ')}`
    const kept = keys.find((k) => /^t\d\.\w+$/.test(k))
    if (chance(0.06)) having = ` HAVING ${pick(['1 = 0', 'NULL = 1', '1 = 1'])}`
    else if (chance(0.35)) {
      having = kept && chance(0.4) ? ` HAVING ${kept} ${chance(0.5) ? 'IS NOT NULL' : `<> ${isText(kept) ? textValue(kept) : '3'}`}` : ` HAVING COUNT(*) ${pick(['>', '<', '>='])} ${int(1, 6)}`
    }
  } else {
    items = Array.from({ length: int(1, 4) }, () => (chance(0.5) ? text(1) : chance(0.85) ? number(1) : predicate(0)))
  }
  function isText(col: string) {
    return col.split('.')[1] in TEXT_VALUES
  }

  const distinct = chance(0.15) ? 'DISTINCT ' : ''
  const base = `SELECT ${distinct}${items.map((x, i) => `${x} AS c${i}`).join(', ')} FROM ${from}${where}${group}${having}`
  const directions = items.map(() => (chance(0.4) ? ' DESC' : ''))
  const order = (positions: number[]) => ` ORDER BY ${positions.map((i) => (chance(0.5) ? `c${i}` : String(i + 1)) + directions[i]).join(', ')}`
  const positions = items.map((_, i) => i).sort(() => next() - 0.5)
  const limit = () => ` LIMIT ${pick([0, 1, 3, 10, 50])}${chance(0.3) ? ` OFFSET ${int(0, 12)}` : ''}`

  const r = next()
  if (r < 0.35) return { sql: base, sortedBy: [], exact: false, unlimited: null }
  if (r < 0.42) return { sql: base + limit(), sortedBy: [], exact: false, unlimited: base }
  if (r < 0.65) {
    const some = positions.slice(0, int(1, positions.length))
    return { sql: base + order(some), sortedBy: some, exact: false, unlimited: null }
  }
  // Sorting by every output column leaves only identical rows tied, so LIMIT has one right answer.
  return { sql: base + order(positions) + limit(), sortedBy: positions, exact: true, unlimited: null }
}
