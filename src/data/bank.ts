import type { Row } from '../engine/ast.ts'
import type { Database } from './database.ts'
import type { Example } from './examples.ts'
import { FIRST, LAST, random } from './tiffin.ts'

/** A made-up bank, the same every time. Its branches, customers and money are all invented. */
export function bank(seed = 21): Database {
  const next = random(seed)
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1))
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]
  const day = (from: string, days: number) => new Date(Date.parse(from) + days * 86_400_000).toISOString().slice(0, 10)
  /** Most amounts are small and a few are very large, as in real life. */
  const money = (lo: number, hi: number, step: number) => Math.round((lo * (hi / lo) ** (next() ** 1.6)) / step) * step

  const CITIES = ['Bengaluru', 'Mumbai', 'Hyderabad', 'Delhi', 'Chennai', 'Pune', 'Kolkata', 'Jamshedpur']
  const branches: Row[] = Array.from({ length: 14 }, (_, i) => {
    const city = CITIES[i % CITIES.length]
    return [i + 1, `${city} ${i < CITIES.length ? 'Main' : pick(['Lake Road', 'Station Road', 'Market'])}`, city, day('1994-04-01', int(0, 9500))]
  })
  const customers: Row[] = Array.from({ length: 420 }, (_, i) => [
    i + 1, `${pick(FIRST)} ${pick(LAST)}`, pick(CITIES), pick(['retail', 'retail', 'retail', 'retail', 'salaried', 'salaried', 'business', 'private']), next() < 0.06 ? 'pending' : 'verified', day('2014-01-01', int(0, 4200)),
  ])

  const accounts: Row[] = []
  const transactions: Row[] = []
  const pending: { account: number; date: string; type: string; channel: string; amount: number }[] = []
  for (const [customer, , city, segment, , joined] of customers) {
    for (let n = next() < 0.35 ? 2 : 1; n > 0; n--) {
      const id = accounts.length + 1
      const type = segment === 'business' && next() < 0.7 ? 'current' : next() < 0.12 ? 'fixed deposit' : 'savings'
      const near = branches.filter((b) => b[2] === city)
      const status = next() < 0.05 ? 'closed' : next() < 0.07 ? 'dormant' : 'active'
      let balance = money(500, type === 'current' ? 900_000 : 250_000, 10)
      const habit = money(300, segment === 'business' ? 90_000 : segment === 'private' ? 60_000 : 9000, 10)
      if (type !== 'fixed deposit' && status === 'active') {
        for (let t = int(0, segment === 'business' ? 22 : 14); t > 0; t--) {
          const credit = next() < 0.5
          // Now and then one payment is far bigger than this account usually makes.
          const amount = Math.max(10, Math.round((habit * (0.3 + next() * 1.4) * (credit ? 1.2 : 1) * (next() < 0.03 ? 9 : 1)) / 10) * 10)
          const channel = amount > 100_000 ? 'NEFT' : credit ? pick(['NEFT', 'UPI', 'cash', 'salary']) : pick(['UPI', 'UPI', 'card', 'ATM', 'NEFT'])
          pending.push({ account: id, date: day('2026-01-01', int(0, 355)), type: credit ? 'credit' : 'debit', channel, amount })
          balance = Math.max(0, balance + (credit ? amount : -amount))
        }
      }
      accounts.push([id, customer, pick(near)[0], type, status, status === 'closed' ? 0 : balance, day(joined as string, int(0, 400))])
    }
  }
  pending.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.account - b.account))
  pending.forEach((p, i) => transactions.push([i + 1, p.account, p.date, p.type, p.channel, p.amount]))

  const loans: Row[] = []
  for (const [customer] of customers) {
    if (next() > 0.38) continue
    const kind = pick(['home', 'car', 'personal', 'personal', 'education', 'gold'])
    const amount = { home: money(900_000, 9_000_000, 10_000), car: money(200_000, 1_500_000, 5000), personal: money(30_000, 800_000, 5000), education: money(100_000, 2_000_000, 5000), gold: money(20_000, 400_000, 1000) }[kind]!
    const rate = { home: 8.4, car: 9.2, personal: 13.5, education: 10.1, gold: 9.8 }[kind]! + int(-6, 12) / 10
    const months = { home: 240, car: 60, personal: 36, education: 84, gold: 12 }[kind]!
    const monthly = rate / 1200
    const emi = Math.round((amount * monthly * (1 + monthly) ** months) / ((1 + monthly) ** months - 1))
    const late = next() < 0.82 ? 0 : next() < 0.6 ? int(5, 60) : int(91, 240)
    loans.push([loans.length + 1, customer, kind, amount, Math.round(rate * 10) / 10, emi, late, day('2022-01-01', int(0, 1700))])
  }

  const table = (name: string, columns: string, rows: Row[]) => ({
    name, rows, columns: columns.split(' ').map((c) => ({ name: c.replace(/[:].*/, ''), type: c.endsWith(':t') ? ('TEXT' as const) : c.endsWith(':r') ? ('REAL' as const) : ('INTEGER' as const) })),
  })
  return {
    title: 'Banking',
    tables: [
      table('branches', 'id name:t city:t opened_on:t', branches),
      table('customers', 'id name:t city:t segment:t kyc:t joined_on:t', customers),
      table('accounts', 'id customer_id branch_id type:t status:t balance opened_on:t', accounts),
      table('transactions', 'id account_id made_on:t type:t channel:t amount', transactions),
      table('loans', 'id customer_id type:t amount interest_rate:r monthly_payment days_late started_on:t', loans),
    ],
    indexes: ['branches.id', 'customers.id', 'accounts.id', 'accounts.customer_id', 'transactions.id', 'loans.id'].map((i) => ({ table: i.split('.')[0], column: i.split('.')[1] })),
    links: [['accounts', 'customer_id', 'customers'], ['accounts', 'branch_id', 'branches'], ['transactions', 'account_id', 'accounts'], ['loans', 'customer_id', 'customers']].map(([t, c, to]) => ({ table: t, column: c, toTable: to, toColumn: 'id' })),
    keys: ['branches', 'customers', 'accounts', 'transactions', 'loans'].map((table) => ({ table, columns: ['id'] })),
    views: [],
    labels: {},
    notes: [],
  }
}

export const BANK_QUESTIONS: Example[] = [
  {
    group: 'Start here',
    title: 'What was transaction 2500?',
    about: 'Looks in the transactions table for the one with id 2500. The index on id takes the database straight to it.',
    tryThis: 'Replace the * with the columns you want, such as made_on, channel, amount.',
    sql: `SELECT *
FROM transactions
WHERE id = 2500`,
  },
  {
    group: 'Start here',
    title: 'Which customers have not finished KYC?',
    about: 'KYC is the identity check every bank has to do. This keeps the customers whose check is still pending.',
    tryThis: 'Add AND segment = \'business\' after the WHERE line to see only business customers.',
    sql: `SELECT name, city, segment, joined_on
FROM customers
WHERE kyc = 'pending'
ORDER BY joined_on`,
  },
  {
    group: 'Start here',
    title: 'How much money is in each type of account?',
    about: 'GROUP BY puts the accounts of each type together. COUNT and SUM then give one total for each type.',
    tryThis: 'Change type to status in both places to see how much sits in dormant accounts.',
    sql: `SELECT type,
       COUNT(*) AS accounts,
       SUM(balance) AS total_balance
FROM accounts
GROUP BY type
ORDER BY total_balance DESC`,
  },
  {
    group: 'Start here',
    title: 'Which branches hold the most money?',
    about: 'Branch names are in one table and balances are in another. JOIN puts each account next to its branch, and SUM adds up the balances.',
    sql: `SELECT branches.name,
       COUNT(*) AS accounts,
       SUM(accounts.balance) AS deposits
FROM accounts
JOIN branches ON branches.id = accounts.branch_id
WHERE accounts.status <> 'closed'
GROUP BY branches.id, branches.name
ORDER BY deposits DESC
LIMIT 5`,
  },
  {
    group: 'Joins',
    title: 'The biggest UPI payments from Mumbai customers',
    about: 'A transaction only knows its account, and an account only knows its customer number. It takes three tables to get from a payment to a name.',
    sql: `SELECT c.name, t.made_on, t.amount
FROM transactions t
JOIN accounts a ON a.id = t.account_id
JOIN customers c ON c.id = a.customer_id
WHERE t.channel = 'UPI' AND t.type = 'debit' AND c.city = 'Mumbai'
ORDER BY t.amount DESC
LIMIT 10`,
  },
  {
    group: 'Joins',
    title: 'Loans that are more than 90 days late',
    about: 'Banks call a loan non-performing once payments are over 90 days late. This lists them with the money the customer still has in the bank.',
    sql: `SELECT c.name, l.type, l.amount, l.days_late,
       SUM(a.balance) AS balance
FROM loans l
JOIN customers c ON c.id = l.customer_id
LEFT JOIN accounts a ON a.customer_id = c.id
WHERE l.days_late > 90
GROUP BY l.id, c.name, l.type, l.amount, l.days_late
ORDER BY l.days_late DESC`,
  },
  {
    group: 'Subqueries',
    title: 'Payments far above what the account usually makes',
    about: 'A simple fraud check: payments more than four times the average for the same account. As written, that average is worked out again for every payment.',
    sql: `SELECT t.id, t.account_id, t.made_on, t.channel, t.amount
FROM transactions t
WHERE t.type = 'debit'
  AND t.amount > 4 * (
    SELECT AVG(usual.amount)
    FROM transactions usual
    WHERE usual.account_id = t.account_id
  )
ORDER BY t.amount DESC`,
  },
  {
    group: 'Subqueries',
    title: 'Active accounts nobody has used this year',
    about: 'Keeps active savings and current accounts that never appear in the transactions table.',
    sql: `SELECT a.id, c.name, a.type, a.balance
FROM accounts a
JOIN customers c ON c.id = a.customer_id
WHERE a.status = 'active' AND a.type <> 'fixed deposit'
  AND NOT EXISTS (
    SELECT 1 FROM transactions t WHERE t.account_id = a.id
  )
ORDER BY a.balance DESC`,
  },
  {
    group: 'Groups and windows',
    title: 'A bank statement with a running total',
    about: 'SUM() OVER adds up the rows so far, so each line shows the total after that payment. It is how a statement is made.',
    tryThis: 'Change 12 to another account number.',
    sql: `SELECT made_on, type, channel, amount,
       SUM(CASE WHEN type = 'credit' THEN amount ELSE -amount END)
         OVER (ORDER BY made_on, id) AS running_total
FROM transactions
WHERE account_id = 12
ORDER BY made_on, id`,
  },
  {
    group: 'Groups and windows',
    title: 'Money in and out, month by month',
    about: 'CASE sends each amount to one of two columns, so one pass over the table gives both totals for every month.',
    sql: `SELECT SUBSTR(made_on, 1, 7) AS month,
       SUM(CASE WHEN type = 'credit' THEN amount ELSE 0 END) AS money_in,
       SUM(CASE WHEN type = 'debit' THEN amount ELSE 0 END) AS money_out,
       COUNT(*) AS payments
FROM transactions
GROUP BY SUBSTR(made_on, 1, 7)
ORDER BY month`,
  },
  {
    group: 'Groups and windows',
    title: 'The two customers with the most money in each city',
    about: 'Adds up every customer\'s balances, numbers them within their city from the highest down, and keeps the first two.',
    sql: `WITH totals AS (
  SELECT c.city, c.name, SUM(a.balance) AS total,
         RANK() OVER (PARTITION BY c.city ORDER BY SUM(a.balance) DESC) AS place
  FROM customers c
  JOIN accounts a ON a.customer_id = c.id
  GROUP BY c.id, c.city, c.name
)
SELECT city, place, name, total
FROM totals
WHERE place <= 2
ORDER BY city, place`,
  },
  {
    group: 'Changing data',
    title: 'Mark small, unused accounts as dormant',
    about: 'Changes the status of active savings accounts with a low balance and no transactions. Nothing changes until you press Run query.',
    sql: `UPDATE accounts
SET status = 'dormant'
WHERE status = 'active' AND type = 'savings' AND balance < 5000
  AND id NOT IN (SELECT account_id FROM transactions)`,
  },
]
