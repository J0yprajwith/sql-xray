import type { Row } from '../engine/ast.ts'
import { Catalog } from '../engine/catalog.ts'
import type { Column } from '../engine/catalog.ts'

/**
 * "Tiffin", a made-up food delivery company. Everything here is generated from a fixed seed,
 * so every visitor sees the same rows and every measurement can be repeated.
 */

/** Mulberry32: a small, fast random number generator that always gives the same sequence for a seed. */
export function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export const FIRST = 'Aarav Aditi Akash Ananya Arjun Bhavna Deepak Divya Farhan Gauri Harsh Ishita Kabir Kavya Kiran Lakshmi Manish Meera Nikhil Nisha Pooja Pranav Rahul Riya Rohan Sana Sandeep Shreya Sneha Tanvi Varun Vikram Yash Zoya'.split(' ')
export const LAST = 'Agarwal Bose Chopra Das Fernandes Ghosh Gupta Iyer Joshi Kapoor Khan Kulkarni Menon Mishra Nair Patel Pillai Rao Reddy Sharma Shetty Singh Varma Yadav'.split(' ')
const CITIES: [string, number][] = [['Bengaluru', 26], ['Hyderabad', 22], ['Mumbai', 18], ['Delhi', 14], ['Chennai', 9], ['Pune', 6], ['Kolkata', 4], ['Jamshedpur', 1]]
const MENU: Record<string, [string, number][]> = {
  'South Indian': [['Masala dosa', 90], ['Idli sambar', 60], ['Filter coffee', 40], ['Curd rice', 80], ['Medu vada', 55]],
  'North Indian': [['Butter chicken', 320], ['Dal makhani', 220], ['Garlic naan', 60], ['Paneer tikka', 260], ['Jeera rice', 140]],
  Biryani: [['Chicken biryani', 280], ['Mutton biryani', 380], ['Veg biryani', 210], ['Mirchi ka salan', 90], ['Raita', 50]],
  Chinese: [['Hakka noodles', 180], ['Gobi manchurian', 170], ['Fried rice', 160], ['Chilli chicken', 240], ['Spring rolls', 130]],
  Street: [['Pav bhaji', 120], ['Pani puri', 50], ['Vada pav', 35], ['Samosa', 25], ['Chole bhature', 130]],
}
const PLACES = ['Annapurna', 'Blue Lotus', 'Charminar', 'Dakshin', 'Emerald', 'Golden Spoon', 'Highway', 'Indigo', 'Kaveri', 'Lantern', 'Mango Tree', 'Nandini', 'Old Town', 'Paradise', 'Rangoli', 'Saffron']
const ENDINGS = ['Kitchen', 'Bhavan', 'Corner', 'House', 'Express']

export const COLUMNS: Record<string, Column[]> = {
  customers: [
    { name: 'id', type: 'INTEGER' }, { name: 'name', type: 'TEXT' }, { name: 'city', type: 'TEXT' },
    { name: 'joined_on', type: 'TEXT' }, { name: 'is_gold', type: 'INTEGER' },
  ],
  restaurants: [
    { name: 'id', type: 'INTEGER' }, { name: 'name', type: 'TEXT' }, { name: 'cuisine', type: 'TEXT' },
    { name: 'city', type: 'TEXT' }, { name: 'rating', type: 'REAL' },
  ],
  riders: [
    { name: 'id', type: 'INTEGER' }, { name: 'name', type: 'TEXT' }, { name: 'city', type: 'TEXT' }, { name: 'vehicle', type: 'TEXT' },
  ],
  orders: [
    { name: 'id', type: 'INTEGER' }, { name: 'customer_id', type: 'INTEGER' }, { name: 'restaurant_id', type: 'INTEGER' },
    { name: 'rider_id', type: 'INTEGER' }, { name: 'placed_on', type: 'TEXT' }, { name: 'status', type: 'TEXT' }, { name: 'amount', type: 'INTEGER' },
  ],
  order_items: [
    { name: 'id', type: 'INTEGER' }, { name: 'order_id', type: 'INTEGER' }, { name: 'dish', type: 'TEXT' },
    { name: 'quantity', type: 'INTEGER' }, { name: 'price', type: 'INTEGER' },
  ],
}

/** How many rows `generate()` makes with its default settings, for pages that don't want to generate them. */
export const ROW_COUNTS: Record<string, number> = { customers: 500, restaurants: 80, riders: 60, orders: 2400, order_items: 4761 }

/** Which column points to which other table's id. */
export const LINKS = [['orders', 'customer_id', 'customers'], ['orders', 'restaurant_id', 'restaurants'], ['orders', 'rider_id', 'riders'], ['order_items', 'order_id', 'orders']]
  .map(([table, column, toTable]) => ({ table, column, toTable, toColumn: 'id' }))

export const DEFAULT_INDEXES = [
  { table: 'customers', column: 'id' }, { table: 'restaurants', column: 'id' }, { table: 'riders', column: 'id' },
  { table: 'orders', column: 'id' }, { table: 'orders', column: 'placed_on' },
  { table: 'order_items', column: 'id' }, { table: 'order_items', column: 'order_id' },
]

export interface Sizes { customers: number; restaurants: number; riders: number; orders: number }

export function generate(seed = 7, sizes: Sizes = { customers: 500, restaurants: 80, riders: 60, orders: 2400 }): Record<string, Row[]> {
  const next = random(seed)
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1))
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]
  const weighted = (list: [string, number][]) => {
    let at = next() * list.reduce((sum, [, w]) => sum + w, 0)
    for (const [value, w] of list) if ((at -= w) < 0) return value
    return list[0][0]
  }
  const day = (year: number, dayOfYear: number) => new Date(Date.UTC(year, 0, 1 + dayOfYear)).toISOString().slice(0, 10)
  const person = () => `${pick(FIRST)} ${pick(LAST)}`

  const customers: Row[] = []
  for (let id = 1; id <= sizes.customers; id++) {
    customers.push([id, person(), weighted(CITIES), day(int(2023, 2025), int(0, 364)), next() < 0.18 ? 1 : 0])
  }

  const cuisines = Object.keys(MENU)
  const restaurants: Row[] = []
  for (let id = 1; id <= sizes.restaurants; id++) {
    // Every city gets at least one restaurant before the weights take over.
    const city = id <= CITIES.length ? CITIES[id - 1][0] : weighted(CITIES)
    const rating = next() < 0.08 ? null : int(28, 49) / 10
    restaurants.push([id, `${pick(PLACES)} ${pick(ENDINGS)}`, pick(cuisines), city, rating])
  }
  const riders: Row[] = []
  for (let id = 1; id <= sizes.riders; id++) riders.push([id, person(), weighted(CITIES), pick(['bike', 'bike', 'scooter', 'cycle'])])

  const cityOf = (rows: Row[], at: number, city: unknown) => rows.filter((r) => r[at] === city)
  const orders: Row[] = []
  const items: Row[] = []
  for (let id = 1; id <= sizes.orders; id++) {
    // Squaring skews the draw: a few regulars order a lot, and some customers never order.
    const customer = customers[Math.floor(next() ** 2 * customers.length)]
    const restaurant = pick(cityOf(restaurants, 3, customer[2]).length ? cityOf(restaurants, 3, customer[2]) : restaurants)
    const local = cityOf(riders, 2, customer[2])
    const status = weighted([['delivered', 86], ['cancelled', 9], ['refunded', 3], ['on the way', 2]])
    const rider = next() < 0.12 || !local.length ? null : pick(local)[0] // no rider means the customer picked it up
    let amount = 0
    for (let n = int(1, 3); n > 0; n--) {
      const [dish, price] = pick(MENU[restaurant[2] as string])
      const quantity = int(1, 3)
      amount += price * quantity
      items.push([items.length + 1, id, dish, quantity, price])
    }
    orders.push([id, customer[0], restaurant[0], rider, day(2026, int(0, 353)), status, amount])
  }
  return { customers, restaurants, riders, orders, order_items: items }
}

export function tiffin(indexes = DEFAULT_INDEXES, data = generate()): Catalog {
  const catalog = new Catalog()
  for (const [name, rows] of Object.entries(data)) catalog.addTable(name, COLUMNS[name].map((c) => (c.name === 'id' ? { ...c, auto: true } : c)), rows, { keys: [{ columns: ['id'], primary: true }] })
  for (const { table, column } of indexes) catalog.createIndex(table, column)
  return catalog
}
