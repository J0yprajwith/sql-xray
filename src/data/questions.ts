import type { Value } from '../engine/ast.ts'
import type { Catalog, Table } from '../engine/catalog.ts'
import { plainName, query, written } from '../engine/index.ts'
import type { Link } from './database.ts'
import type { Example } from './examples.ts'

/** What a column is good for in a question. */
interface Facts {
  name: string
  text: boolean
  /** Different in every row, so it can name one row. */
  unique: boolean
  link: Link | null
  kind: 'key' | 'link' | 'name' | 'group' | 'amount' | 'date' | 'other'
}

const CODE = /(^|_)(id|key|code|no|num|number|zip|pin|postcode|postal_code|phone|fax|mobile|year|month|day|lat|lng|lon|latitude|longitude|version|sort|position|rank|line|uuid|guid|hash|password|token)$|id$/
const NAMES = ['name', 'title', 'full_name', 'fullname', 'label', 'email', 'username', 'description']
const AMOUNTS = /amount|total|price|revenue|sales|balance|salary|cost|value|budget|quantity|qty|score|rating|size|length|duration|population|count/

const some = (table: Table, column: string) => {
  const at = table.columns.findIndex((c) => c.name === column)
  const out: Exclude<Value, null>[] = []
  for (const row of table.rows) {
    const v = row?.[at] ?? null
    if (v !== null && out.push(v) >= 200) break
  }
  return out
}

/** `order_items` and `OrderItems` both read as "order items". */
const words = (name: string) => name.replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2').replace(/_+/g, ' ').trim().toLowerCase()
const literal = (v: Value) => (typeof v === 'string' ? `'${v.replaceAll("'", "''")}'` : String(v))
const SAME = /(people|children|staff|data|media|news|series|history|inventory|info|information|stock|equipment|feedback|log)$/
/** One of them: orders to order, cities to city. */
const single = (name: string) =>
  SAME.test(name) ? name.replace(/people$/, 'person').replace(/children$/, 'child') : /ies$/.test(name) ? name.replace(/ies$/, 'y') : /(ss|us|is)$/.test(name) ? name : /(ches|shes|xes|sses)$/.test(name) ? name.slice(0, -2) : name.replace(/s$/, '')
/** Several of them, for tables named after a single one: track to tracks. */
const several = (name: string) =>
  SAME.test(name) || single(name) !== name ? name : /[^aeiou]y$/.test(name) ? name.replace(/y$/, 'ies') : /(s|x|ch|sh)$/.test(name) ? `${name}es` : `${name}s`
/** Things that tables are often named after one of. Other names, such as sales_messy, don't read well as "sales messies". */
const THINGS = new Set(`account actor address album animal appointment article artist author bill book booking branch brand budget car card case category city class client comment company
  contact contract country course customer department device doctor document driver employee event exam expense film flight game genre goal group guest hotel image invoice item job journey language lead
  lecture lesson line loan location machine manager match medicine member message movie office order page part passenger patient payment person phone photo place player playlist post product project
  property province purchase question rating reading region rental report request reservation restaurant review rider ride role room route sale school score season section seller sensor service session
  shipment shop show song state station stop store student subject subscription supplier tag task teacher team term ticket track transaction transfer trip unit user vehicle vendor visit visitor warehouse worker`.split(/\s+/))
/** Whether a name can be counted in English: orders, order items, customer. */
const countable = (name: string) => {
  const last = name.split(' ').at(-1)!
  return SAME.test(last) || THINGS.has(last) || (THINGS.has(single(last)) || (single(last) !== last && /^[a-z]{4,}$/.test(last)))
}

/**
 * Links between tables that the file doesn't spell out. A column called customer_id is taken to point to customers.id
 * if nearly all of its values are really there.
 */
export function findLinks(catalog: Catalog, known: Link[]): Link[] {
  const links = known.filter((l, i) => known.findIndex((k) => k.table === l.table && k.column === l.column) === i)
  const has = (table: string, column: string) => links.some((l) => l.table === table && l.column === column)
  const isUnique = (t: Table, column: string) => t.count > 0 && t.stats.get(column)!.distinct === t.count
  const tables = [...catalog.tables.values()].filter((t) => t.count > 1)
  for (const table of tables) {
    for (const { name, type } of table.columns) {
      if (has(table.name, name)) continue
      for (const other of tables) {
        if (other === table) continue
        const one = single(other.name)
        const key = other.columns.find((c) => c.type === type && isUnique(other, c.name) && (
          c.name === 'id' ? [`${one}_id`, `${one}id`, `${other.name}_id`, `id_${one}`].includes(name)
          : c.name === name && /id$|code$|key$|no$|^id_/.test(name) && !isUnique(table, name)))
        if (!key) continue
        const at = other.columns.indexOf(key)
        const there = new Set(other.rows.map((r) => r?.[at]))
        const values = some(table, name)
        if (values.length && values.filter((v) => there.has(v)).length >= values.length * 0.9) {
          links.push({ table: table.name, column: name, toTable: other.name, toColumn: key.name })
          break
        }
      }
    }
  }
  return links
}

function study(table: Table, links: Link[]): Facts[] {
  return table.columns.map(({ name, type }): Facts => {
    const stats = table.stats.get(name)!
    const link = links.find((l) => l.table === table.name && l.column === name) ?? null
    const unique = table.count > 1 && stats.distinct === table.count
    const text = type === 'TEXT'
    const values = some(table, name)
    const base = { name, text, unique, link }
    if (!values.length || values.some((v) => typeof v === 'string' && /^\([\d,]+ bytes?\)$/.test(v))) return { ...base, kind: 'other' }
    if (link) return { ...base, kind: 'link' }
    if (text && values.every((v) => /^\d{4}-\d\d-\d\d/.test(v as string))) return { ...base, kind: 'date' }
    const long = text && values.some((v) => (v as string).length > 60)
    if (unique && CODE.test(name)) return { ...base, kind: 'key' }
    // 1, 2, 3 and so on number the rows, whatever the column is called.
    const bounds = stats.bounds as number[]
    if (unique && type === 'INTEGER' && stats.nullFraction === 0 && bounds.at(-1)! - bounds[0] < table.count * 1.5) return { ...base, kind: 'key' }
    if (text && !long && (NAMES.includes(name) || /name$|title$/.test(name)) && stats.distinct > table.count * 0.3) return { ...base, kind: 'name' }
    if (/^(first|last|middle|sur|given|family)_?name$/.test(name)) return { ...base, kind: 'other' }
    if (!long && stats.distinct >= 2 && stats.distinct <= Math.min(40, table.count / 3) && (text ? !CODE.test(name) || stats.distinct <= 12 : stats.distinct <= 8 && !AMOUNTS.test(name) && !CODE.test(name))) return { ...base, kind: 'group' }
    if (!text && !CODE.test(name) && stats.distinct > 5) return { ...base, kind: 'amount' }
    return { ...base, kind: unique ? 'key' : 'other' }
  })
}

/**
 * Writes starter questions for a database nobody has described. Each one comes from a pattern that fits the tables,
 * and only questions that run and have an answer are kept. `about` limits them to those that use one of these tables.
 */
export function writeQuestions(catalog: Catalog, links: Link[], labels: Record<string, string> = {}, about?: ReadonlySet<string>): Example[] {
  const all = [...catalog.tables.values()].filter((t) => t.count > 0).sort((a, b) => b.count - a.count)
  const tables = about ? all.filter((t) => about.has(t.name)) : all
  if (!tables.length) return []
  const facts = new Map(all.map((t) => [t.name, study(t, links)]))
  const of = (t: Table, kind: Facts['kind']) => facts.get(t.name)!.filter((f) => f.kind === kind)
  const amount = (t: Table) => of(t, 'amount').sort((a, b) => Number(AMOUNTS.test(b.name)) - Number(AMOUNTS.test(a.name)))[0]
  const nameOf = (t: Table) => of(t, 'name').sort((a, b) => (NAMES.indexOf(a.name) + 99) % 99 - ((NAMES.indexOf(b.name) + 99) % 99))[0]
  const keyOf = (t: Table) => of(t, 'key').sort((a, b) => Number(!!catalog.findIndex(t.name, b.name)) - Number(!!catalog.findIndex(t.name, a.name)))[0]
  const say = (name: string) => labels[name] ?? name
  const w = (name: string) => (written(name) === name ? say(name) : written(name))
  /** The rows of a table, one of them, and a column, in plain English. */
  const many = (t: Table) => (countable(words(say(t.name))) ? several(words(say(t.name))) : `rows of ${say(t.name)}`)
  const one = (t: Table) => (countable(words(say(t.name))) ? single(words(say(t.name))) : `row of ${say(t.name)}`)
  /** "for each city", or "for each value of active" when the values are only 0 and 1. */
  const each = (f: Facts) => (f.text ? read(f.name) : `value of ${say(f.name)}`)
  const read = (name: string) => words(say(name))
  const totalOf = (name: string) => (/total|sum/.test(name) ? `sum_of_${name}` : `total_${name}`)
  const col = (t: Table, c: string) => `${w(t.name)}.${w(c)}`

  const questions: Example[] = []
  const add = (group: Example['group'], title: string, about: string, sql: string, tryThis?: string) => {
    if (questions.some((q) => q.sql === sql || q.title === title)) return false
    try {
      if (!query(sql, catalog).rows.length) return false
    } catch {
      return false // a pattern that doesn't fit after all
    }
    questions.push({ group, title, about, sql, ...(tryThis && { tryThis }) })
    return true
  }
  const firstOf = <T>(list: T[], ask: (item: T) => boolean) => list.some(ask)
  /** A few columns that say something about a row. */
  const summary = (t: Table, limit = 4) => {
    const order: Facts['kind'][] = ['key', 'name', 'date', 'amount', 'group', 'other', 'link']
    const picked = [...facts.get(t.name)!].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind)).slice(0, limit)
    return facts.get(t.name)!.filter((f) => picked.includes(f)).map((f) => f.name)
  }

  // One row by its key, from the biggest table that has an index to find it with.
  firstOf(tables.filter((t) => t.count >= 20), (t) => {
    const key = keyOf(t)
    if (!key || !catalog.findIndex(t.name, key.name)) return false
    const at = t.columns.findIndex((c) => c.name === key.name)
    const value = t.rows[Math.floor(t.rows.length / 2)]?.[at] ?? null
    if (value === null || String(value).length > 24) return false
    return add('Start here', `Which ${one(t)} has ${read(key.name)} ${value}?`,
      `Looks in the ${say(t.name)} table for the one row whose ${say(key.name)} is ${value}. WHERE keeps only the rows you ask for.`,
      `SELECT ${[key.name, ...summary(t, 5).filter((c) => c !== key.name)].slice(0, 5).map(w).join(', ')}\nFROM ${w(t.name)}\nWHERE ${w(key.name)} = ${literal(value)}`,
      `Change ${value} to another ${read(key.name)} and run it again.`)
  })

  // Rows that share a value.
  firstOf([...tables].sort((a, b) => Number(!!nameOf(b)) - Number(!!nameOf(a))), (t) => {
    const group = of(t, 'group').find((g) => g.text)
    if (!group || t.count < 10) return false
    const common = [...t.stats.get(group.name)!.common.keys()]
    const value = common[Math.floor(common.length / 2)]
    const label = nameOf(t)
    return typeof value === 'string' && value !== '' && add('Start here', `Which ${many(t)} have the ${read(group.name)} "${value}"?`,
      `Goes through the ${say(t.name)} table and keeps the rows whose ${say(group.name)} is ${value}.${label ? ` ORDER BY sorts them by ${say(label.name)}.` : ''}`,
      `SELECT ${[...new Set([...(label ? [label.name] : []), ...summary(t, 4)])].filter((c) => c !== group.name).slice(0, 4).map(w).join(', ')}\nFROM ${w(t.name)}\nWHERE ${w(group.name)} = ${literal(value)}${label ? `\nORDER BY ${w(label.name)}` : ''}\nLIMIT 20`,
      `If there's an Add index button under "Make it faster still", press it. The database can then jump straight to ${value}.`)
  })

  // The biggest of something.
  const spread = (t: Table) => t.stats.get(amount(t).name)!.distinct
  const measured = tables.filter((t) => amount(t)).sort((a, b) => spread(b) - spread(a))
  firstOf(measured, (t) => {
    const a = amount(t)
    return add('Start here', `Which five ${many(t)} have the biggest ${read(a.name)}?`,
      `Sorts the ${say(t.name)} table by ${say(a.name)}, largest first, and stops after five. DESC means descending.`,
      `SELECT ${[...new Set([...summary(t, 4).filter((c) => c !== a.name).slice(0, 3), a.name])].map(w).join(', ')}\nFROM ${w(t.name)}\nORDER BY ${w(a.name)} DESC\nLIMIT 5`,
      'Remove DESC to see the five smallest instead. Empty values (NULL) come first when you do.')
  })

  // How many of each.
  const grouped = tables
    .filter((t) => t.count >= 10)
    .flatMap((t) => of(t, 'group').map((group) => ({ t, group, few: t.stats.get(group.name)!.distinct <= 15 })))
    .sort((x, y) => Number(y.few) - Number(x.few) || Number(y.group.text) - Number(x.group.text) || Number(!!amount(y.t)) - Number(!!amount(x.t)))
  firstOf(grouped, ({ t, group }) => {
    const a = amount(t)
    return add('Start here', `How many ${many(t)} are there for each ${each(group)}?`,
      `GROUP BY puts the rows with the same ${say(group.name)} together. COUNT(*) then counts each group${a ? `, and AVG works out its average ${say(a.name)}` : ''}.`,
      `SELECT ${w(group.name)}, COUNT(*) AS how_many${a ? `,\n       ROUND(AVG(${w(a.name)}), 2) AS average_${a.name}` : ''}\nFROM ${w(t.name)}\nGROUP BY ${w(group.name)}\nORDER BY how_many DESC`)
  })

  const joins = links
    .map((l) => ({ ...l, child: catalog.tables.get(l.table)!, parent: catalog.tables.get(l.toTable)! }))
    .filter((j) => j.child?.count && j.parent?.count > 1 && j.child !== j.parent && (!about || about.has(j.table) || about.has(j.toTable)))
    .sort((a, b) => Number(!!nameOf(b.parent)) - Number(!!nameOf(a.parent)) || b.child.count * b.parent.count - a.child.count * a.parent.count)
  const on = (j: (typeof joins)[number]) => `${col(j.parent, j.toColumn)} = ${col(j.child, j.column)}`

  // Two tables together.
  firstOf(joins.filter((j) => nameOf(j.parent)), (j) => {
    const label = nameOf(j.parent)
    const a = amount(j.child)
    return add('Start here', `Which ${many(j.parent)} have the most ${many(j.child)}?`,
      `${say(label.name)} is in the ${say(j.parent.name)} table, and the rows to count are in ${say(j.child.name)}. JOIN puts them side by side, and GROUP BY counts them for each ${one(j.parent)}.`,
      `SELECT ${col(j.parent, label.name)}, COUNT(*) AS how_many${a ? `,\n       ROUND(SUM(${col(j.child, a.name)}), 2) AS ${totalOf(a.name)}` : ''}\nFROM ${w(j.child.name)}\nJOIN ${w(j.parent.name)} ON ${on(j)}\nGROUP BY ${col(j.parent, j.toColumn)}, ${col(j.parent, label.name)}\nORDER BY how_many DESC\nLIMIT 10`,
      'Go through the plan with the Next button. As written, every row of one table is compared with every row of the other. Watch what replaces that.')
  })
  firstOf(joins.filter((j) => amount(j.child) && nameOf(j.parent)), (j) => {
    const a = amount(j.child)
    const filter = of(j.parent, 'group').find((g) => g.text)
    const value = filter && [...j.parent.stats.get(filter.name)!.common.keys()][0]
    return add('Joins', `The ten ${many(j.child)} with the biggest ${read(a.name)}, and their ${one(j.parent)}${value ? ` (${read(filter.name)} ${value})` : ''}`,
      `Puts each row of ${say(j.child.name)} next to the ${one(j.parent)} it belongs to, then keeps the ten with the biggest ${say(a.name)}.`,
      `SELECT ${col(j.parent, nameOf(j.parent).name)}, ${summary(j.child, 3).filter((c) => c !== a.name).slice(0, 2).map((c) => col(j.child, c)).concat(col(j.child, a.name)).join(', ')}\nFROM ${w(j.child.name)}\nJOIN ${w(j.parent.name)} ON ${on(j)}${value ? `\nWHERE ${col(j.parent, filter.name)} = ${literal(value)}` : ''}\nORDER BY ${col(j.child, a.name)} DESC\nLIMIT 10`)
  })
  // Three tables, one link carrying on from the other.
  firstOf(joins, (j) => firstOf(joins.filter((k) => k.child === j.parent && k.parent !== j.child && nameOf(k.parent)), (k) => {
    const label = nameOf(k.parent)
    const a = amount(j.child)
    return add('Joins', `${many(j.child)} for each ${one(k.parent)}, through ${many(j.parent)}`,
      `Joins three tables: ${say(j.child.name)}, ${say(j.parent.name)} and ${say(k.parent.name)}. The optimizer can start with any of them, and picks the order that costs least.`,
      `SELECT ${col(k.parent, label.name)}, COUNT(*) AS how_many${a ? `,\n       ROUND(SUM(${col(j.child, a.name)}), 2) AS ${totalOf(a.name)}` : ''}\nFROM ${w(j.child.name)}\nJOIN ${w(j.parent.name)} ON ${on(j)}\nJOIN ${w(k.parent.name)} ON ${on(k)}\nGROUP BY ${col(k.parent, k.toColumn)}, ${col(k.parent, label.name)}\nORDER BY how_many DESC\nLIMIT 10`)
  }))

  // Three tables, two links from the same one.
  firstOf(joins.filter((j) => amount(j.child) && nameOf(j.parent)), (j) => firstOf(joins.filter((k) => k.child === j.child && k.parent !== j.parent && nameOf(k.parent)), (k) => {
    const a = amount(j.child)
    const [first, second] = [one(j.parent), one(k.parent)]
    const alias = (name: string) => written(plainName(name))
    return add('Joins', `The ten biggest ${many(j.child)}, with the ${first} and the ${second}`,
      `Joins three tables. Each row of ${say(j.child.name)} belongs to one ${first} and one ${second}, and the optimizer picks which to look up first.`,
      `SELECT ${col(j.parent, nameOf(j.parent).name)} AS ${alias(first)}, ${col(k.parent, nameOf(k.parent).name)} AS ${alias(second)}, ${col(j.child, a.name)}\nFROM ${w(j.child.name)}\nJOIN ${w(j.parent.name)} ON ${on(j)}\nJOIN ${w(k.parent.name)} ON ${on(k)}\nORDER BY ${col(j.child, a.name)} DESC\nLIMIT 10`)
  }))

  // Rows with no partner.
  firstOf(joins.filter((j) => nameOf(j.parent)), (j) =>
    add('Subqueries', `Which ${many(j.parent)} have no ${many(j.child)}?`,
      `NOT EXISTS keeps the rows of ${say(j.parent.name)} that never appear in ${say(j.child.name)}. As written, the inner query runs again for every one of them.`,
      `SELECT ${[...new Set([nameOf(j.parent).name, ...summary(j.parent, 3)])].map(w).join(', ')}\nFROM ${w(j.parent.name)}\nWHERE NOT EXISTS (\n  SELECT 1 FROM ${w(j.child.name)}\n  WHERE ${on(j)}\n)\nORDER BY ${w(nameOf(j.parent).name)}`))
  // Far above the average of its own group.
  firstOf(joins.filter((j) => amount(j.child)), (j) => {
    const a = amount(j.child)
    return add('Subqueries', `${many(j.child)} far above the average for their ${one(j.parent)}`,
      `Finds rows whose ${say(a.name)} is more than twice the average for the same ${one(j.parent)}. As written, that average is worked out again for every row.`,
      `SELECT ${[...new Set([...summary(j.child, 3), j.column, a.name])].map((c) => `x.${w(c)}`).join(', ')}\nFROM ${w(j.child.name)} x\nWHERE x.${w(a.name)} > 2 * (\n  SELECT AVG(y.${w(a.name)})\n  FROM ${w(j.child.name)} y\n  WHERE y.${w(j.column)} = x.${w(j.column)}\n)\nORDER BY x.${w(a.name)} DESC\nLIMIT 20`)
  })

  // The best few of every group.
  firstOf(measured, (t) => {
    const group = grouped.find((g) => g.t === t && g.group.text)?.group
    const a = amount(t)
    if (!group) return false
    const label = nameOf(t) ?? keyOf(t)
    return add('Groups and windows', `The top two ${many(t)} by ${read(a.name)} for each ${each(group)}`,
      `RANK() numbers the rows of each ${say(group.name)} from the biggest ${say(a.name)} down. The outer query then keeps the first two.`,
      `SELECT *\nFROM (\n  SELECT ${[group.name, ...(label ? [label.name] : []), a.name].map(w).join(', ')},\n         RANK() OVER (PARTITION BY ${w(group.name)} ORDER BY ${w(a.name)} DESC) AS place\n  FROM ${w(t.name)}\n) ranked\nWHERE place <= 2\nORDER BY ${w(group.name)}, place`)
  })
  firstOf(tables.filter((t) => t.count >= 20), (t) => {
    const date = of(t, 'date')[0]
    if (!date) return false
    const a = amount(t)
    const [from, to] = [t.stats.get(date.name)!.bounds[0], t.stats.get(date.name)!.bounds.at(-1)] as string[]
    const part = from.slice(0, 4) === to.slice(0, 4) || Number(to.slice(0, 4)) - Number(from.slice(0, 4)) < 3 ? { length: 7, name: 'month' } : { length: 4, name: 'year' }
    return add('Groups and windows', `${many(t)} by ${part.name}`,
      `SUBSTR takes the first ${part.length} characters of ${say(date.name)}, which is the ${part.name}. GROUP BY then counts the rows in each.`,
      `SELECT SUBSTR(${w(date.name)}, 1, ${part.length}) AS ${part.name}, COUNT(*) AS how_many${a ? `,\n       ROUND(SUM(${w(a.name)}), 2) AS ${totalOf(a.name)}` : ''}\nFROM ${w(t.name)}\nGROUP BY SUBSTR(${w(date.name)}, 1, ${part.length})\nORDER BY ${part.name}`)
  })

  // A database with none of that still has rows to look at.
  if (questions.length < 3) for (const t of tables.slice(0, 5)) add('Start here', `What's in ${read(t.name)}?`, `Shows the first ten rows of ${say(t.name)}. The star means every column.`, `SELECT *\nFROM ${w(t.name)}\nLIMIT 10`)
  return questions.map((q) => ({ ...q, title: q.title[0].toUpperCase() + q.title.slice(1) }))
}
