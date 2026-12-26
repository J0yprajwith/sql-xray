export interface Example {
  title: string
  sql: string
}

export const EXAMPLES: Example[] = [
  {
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
    title: 'Customers who never ordered',
    sql: `SELECT c.name, c.city, c.joined_on
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id
WHERE o.id IS NULL
ORDER BY c.joined_on
LIMIT 10`,
  },
  {
    title: 'A LEFT JOIN that isn\'t one',
    sql: `SELECT d.name, d.vehicle, o.placed_on, o.amount
FROM riders d
LEFT JOIN orders o ON o.rider_id = d.id
WHERE o.amount > 1500 AND o.status = 'delivered'
ORDER BY o.amount DESC`,
  },
  {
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
    title: 'One week, using an index',
    sql: `SELECT placed_on, COUNT(*) AS orders, SUM(amount) AS revenue
FROM orders
WHERE placed_on BETWEEN '2026-03-01' AND '2026-03-07'
GROUP BY placed_on
ORDER BY placed_on`,
  },
  {
    title: 'One month, hiding the index',
    sql: `SELECT status, COUNT(*) AS orders
FROM orders
WHERE SUBSTR(placed_on, 1, 7) = '2026-03'
GROUP BY status
ORDER BY orders DESC`,
  },
  {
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
]
