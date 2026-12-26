export interface Example {
  group: 'Joins' | 'Subqueries' | 'Indexes' | 'Groups and windows' | 'Changing data'
  title: string
  sql: string
}

export const EXAMPLES: Example[] = [
  {
    group: 'Joins',
    title: 'Four tables, written badly',
    sql: `SELECT c.name, r.name AS restaurant, i.dish, o.amount
FROM order_items i
JOIN orders o ON o.id = i.order_id
JOIN restaurants r ON r.id = o.restaurant_id
JOIN customers c ON c.id = o.customer_id
WHERE c.city = 'Jamshedpur'
  AND r.cuisine = 'Biryani'
  AND o.amount > 5 * 100
ORDER BY o.amount DESC
LIMIT 10`,
  },
  {
    group: 'Joins',
    title: "A LEFT JOIN that isn't one",
    sql: `SELECT d.name, d.vehicle, o.placed_on, o.amount
FROM riders d
LEFT JOIN orders o ON o.rider_id = d.id
WHERE o.amount > 1500 AND o.status = 'delivered'
ORDER BY o.amount DESC`,
  },
  {
    group: 'Joins',
    title: 'Top restaurants and cyclists in every city',
    sql: `SELECT COALESCE(top.city, bikes.city) AS city,
       top.restaurants, bikes.cyclists
FROM (SELECT city, COUNT(*) AS restaurants
      FROM restaurants WHERE rating >= 4.5 GROUP BY city) top
FULL JOIN (SELECT city, COUNT(*) AS cyclists
           FROM riders WHERE vehicle = 'cycle' GROUP BY city) bikes
  ON bikes.city = top.city
ORDER BY city`,
  },
  {
    group: 'Subqueries',
    title: "Orders far above that customer's average",
    sql: `SELECT o.id, o.customer_id, o.amount
FROM orders o
WHERE o.amount > 3 * (
  SELECT AVG(past.amount)
  FROM orders past
  WHERE past.customer_id = o.customer_id
)
ORDER BY o.amount DESC`,
  },
  {
    group: 'Subqueries',
    title: 'Customers who never ordered',
    sql: `SELECT c.name, c.city, c.joined_on
FROM customers c
WHERE NOT EXISTS (
  SELECT 1 FROM orders o WHERE o.customer_id = c.id
)
ORDER BY c.joined_on`,
  },
  {
    group: 'Subqueries',
    title: 'Gold members who spent the most on one order',
    sql: `SELECT c.name, o.placed_on, o.amount
FROM customers c
JOIN orders o ON o.customer_id = c.id
WHERE c.is_gold = 1
  AND o.amount = (SELECT MAX(amount) FROM orders
                  WHERE customer_id IN (SELECT id FROM customers WHERE is_gold = 1))`,
  },
  {
    group: 'Subqueries',
    title: 'Cities with customers but no top-rated restaurant',
    sql: `SELECT city FROM customers
EXCEPT
SELECT city FROM restaurants WHERE rating >= 4.7
ORDER BY city`,
  },
  {
    group: 'Groups and windows',
    title: 'Best two restaurants for each cuisine',
    sql: `WITH ranked AS (
  SELECT r.cuisine, r.name, SUM(o.amount) AS revenue,
         RANK() OVER (PARTITION BY r.cuisine
                      ORDER BY SUM(o.amount) DESC) AS place
  FROM orders o
  JOIN restaurants r ON r.id = o.restaurant_id
  GROUP BY r.id, r.cuisine, r.name
)
SELECT cuisine, place, name, revenue
FROM ranked
WHERE place <= 2 AND cuisine IN ('Biryani', 'Chinese')
ORDER BY cuisine, place`,
  },
  {
    group: 'Groups and windows',
    title: 'Daily revenue with a 7-day average',
    sql: `SELECT placed_on, SUM(amount) AS revenue,
       ROUND(AVG(SUM(amount)) OVER (
         ORDER BY placed_on
         ROWS BETWEEN 6 PRECEDING AND CURRENT ROW), 0) AS week_average
FROM orders
WHERE placed_on BETWEEN '2026-03-01' AND '2026-03-31'
GROUP BY placed_on
ORDER BY placed_on`,
  },
  {
    group: 'Groups and windows',
    title: 'Refunds on every day of a week, zeros included',
    sql: `WITH RECURSIVE days(day) AS (
  VALUES ('2026-12-14')
  UNION ALL
  SELECT DATE(day, '+1 day') FROM days WHERE day < '2026-12-20'
)
SELECT day, COUNT(o.id) AS refunds, TOTAL(o.amount) AS amount
FROM days
LEFT JOIN orders o ON o.placed_on = day AND o.status = 'refunded'
GROUP BY day
ORDER BY day`,
  },
  {
    group: 'Groups and windows',
    title: 'Revenue by cuisine',
    sql: `SELECT r.cuisine,
       COUNT(*) AS orders,
       SUM(o.amount) AS revenue,
       ROUND(AVG(r.rating), 2) AS avg_rating
FROM orders o
JOIN restaurants r ON r.id = o.restaurant_id
WHERE o.status = 'delivered'
GROUP BY r.cuisine
HAVING r.cuisine <> 'Street' AND COUNT(*) > 100
ORDER BY revenue DESC`,
  },
  {
    group: 'Groups and windows',
    title: 'Best-selling dishes for Gold members',
    sql: `SELECT i.dish, SUM(i.quantity) AS sold, COUNT(DISTINCT c.id) AS customers
FROM customers c
JOIN orders o ON o.customer_id = c.id
JOIN order_items i ON i.order_id = o.id
WHERE c.is_gold = 1 AND o.placed_on >= '2026-06-01'
GROUP BY i.dish
ORDER BY sold DESC, i.dish
LIMIT 8`,
  },
  {
    group: 'Indexes',
    title: 'Latest orders, without sorting',
    sql: `SELECT o.placed_on, c.name, o.amount, o.status
FROM orders o
JOIN customers c ON c.id = o.customer_id
ORDER BY o.placed_on DESC
LIMIT 10`,
  },
  {
    group: 'Indexes',
    title: 'Two indexes for one OR',
    sql: `SELECT id, placed_on, status, amount
FROM orders
WHERE placed_on = '2026-07-01' OR id IN (12, 1200, 2399)
ORDER BY id`,
  },
  {
    group: 'Indexes',
    title: 'One week, using an index',
    sql: `SELECT placed_on, COUNT(*) AS orders, SUM(amount) AS revenue
FROM orders
WHERE placed_on BETWEEN '2026-03-01' AND '2026-03-07'
GROUP BY placed_on
ORDER BY placed_on`,
  },
  {
    group: 'Indexes',
    title: 'One month, hiding the index',
    sql: `SELECT status, COUNT(*) AS orders
FROM orders
WHERE SUBSTR(placed_on, 1, 7) = '2026-03'
GROUP BY status
ORDER BY orders DESC`,
  },
  {
    group: 'Changing data',
    title: 'Refund old cancelled orders',
    sql: `UPDATE orders
SET status = 'refunded'
WHERE status = 'cancelled' AND placed_on < '2026-03-01'`,
  },
  {
    group: 'Changing data',
    title: 'Delete the orders of one city',
    sql: `DELETE FROM orders
WHERE customer_id IN (
  SELECT id FROM customers WHERE city = 'Kolkata'
)`,
  },
]
