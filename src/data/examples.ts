export interface Example {
  group: 'Start here' | 'Joins' | 'Subqueries' | 'Indexes' | 'Groups and windows' | 'Changing data' | 'About the table you added'
  title: string
  /** What the query does, for someone who can't read SQL yet. */
  about: string
  /** A small change worth making. */
  tryThis?: string
  sql: string
}

export const EXAMPLES: Example[] = [
  {
    group: 'Start here',
    title: 'What happened to order 1200?',
    about: 'Looks in the orders table for the one with id 1200, and shows its date, amount and status.',
    tryThis: 'Change 1200 to any number up to 2400 and run it again.',
    sql: `SELECT placed_on, amount, status
FROM orders
WHERE id = 1200`,
  },
  {
    group: 'Start here',
    title: 'Which customers live in Jamshedpur?',
    about: 'Goes through the customers table, keeps the ones whose city is Jamshedpur, and sorts them by name.',
    tryThis: 'Press Add index under "Make it faster still". The database can then jump straight to Jamshedpur instead of checking all 500 customers.',
    sql: `SELECT name, joined_on
FROM customers
WHERE city = 'Jamshedpur'
ORDER BY name`,
  },
  {
    group: 'Start here',
    title: 'What are the five biggest orders?',
    about: 'Puts the orders in order of amount, largest first, and stops after five. DESC means descending.',
    tryThis: 'Remove DESC to see the five smallest orders instead.',
    sql: `SELECT id, placed_on, amount
FROM orders
ORDER BY amount DESC
LIMIT 5`,
  },
  {
    group: 'Start here',
    title: 'Who placed the biggest orders in Jamshedpur?',
    about: 'Names are in the customers table and amounts are in the orders table. JOIN puts each order next to the customer who placed it.',
    tryThis: 'Go through the plan with the Next button. As written, the database compares all 2,400 orders with all 500 customers. Watch what replaces that.',
    sql: `SELECT customers.name, orders.id, orders.amount
FROM orders
JOIN customers ON customers.id = orders.customer_id
WHERE customers.city = 'Jamshedpur'
ORDER BY orders.amount DESC
LIMIT 5`,
  },
  {
    group: 'Start here',
    title: 'Which city brings in the most money?',
    about: 'GROUP BY puts the orders of each city together. COUNT and SUM then give one total for each city.',
    tryThis: 'Change restaurants.city to restaurants.cuisine in both places to compare cuisines instead.',
    sql: `SELECT restaurants.city,
       COUNT(*) AS orders,
       SUM(orders.amount) AS revenue
FROM orders
JOIN restaurants ON restaurants.id = orders.restaurant_id
WHERE orders.status = 'delivered'
GROUP BY restaurants.city
ORDER BY revenue DESC`,
  },
  {
    group: 'Joins',
    title: 'Four tables, written badly',
    about: "The biggest biryani orders from customers in Jamshedpur, with the restaurant and the dishes. The tables are joined in a bad order, so there's a lot to fix.",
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
    about: 'Delivered orders above 1,500, with the rider who took them. LEFT JOIN asks to keep riders who have no orders, but WHERE then drops them, so a plain JOIN gives the same answer.',
    sql: `SELECT d.name, d.vehicle, o.placed_on, o.amount
FROM riders d
LEFT JOIN orders o ON o.rider_id = d.id
WHERE o.amount > 1500 AND o.status = 'delivered'
ORDER BY o.amount DESC`,
  },
  {
    group: 'Joins',
    title: 'Top restaurants and cyclists in every city',
    about: 'For each city, how many restaurants are rated 4.5 or higher and how many riders use a cycle. FULL JOIN keeps the cities that have only one of the two.',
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
    about: 'Orders worth more than three times what that customer usually spends. As written, the inner query works out the average again for every single order.',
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
    about: "Customers who don't appear in the orders table at all, starting with the one who joined first.",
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
    about: 'The biggest order any Gold member has placed, and who placed it. The inner queries find the amount, and the outer one finds the customer.',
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
    about: 'Takes every city that has customers, then removes the ones with a restaurant rated 4.7 or higher.',
    sql: `SELECT city FROM customers
EXCEPT
SELECT city FROM restaurants WHERE rating >= 4.7
ORDER BY city`,
  },
  {
    group: 'Groups and windows',
    title: 'Best two restaurants for each cuisine',
    about: 'Ranks Biryani and Chinese restaurants by revenue, each cuisine on its own, and keeps the first two. WITH gives a query a name, so the next one can use it like a table.',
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
    about: 'Revenue for each day of March, next to the average of that day and the six before it. OVER lets a row look at its neighbours.',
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
    about: 'Makes a list of seven days first, then counts the refunds on each. Days without a refund show 0 instead of going missing.',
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
    about: 'Orders, revenue and average rating for each cuisine except Street. HAVING filters whole groups, the way WHERE filters rows.',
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
    about: 'The eight dishes Gold members have bought the most of since June.',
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
    about: 'The ten newest orders. The index on placed_on is already in date order, so the database can read it backwards and stop after ten.',
    sql: `SELECT o.placed_on, c.name, o.amount, o.status
FROM orders o
JOIN customers c ON c.id = o.customer_id
ORDER BY o.placed_on DESC
LIMIT 10`,
  },
  {
    group: 'Indexes',
    title: 'Two indexes for one OR',
    about: 'The orders from one day, plus three more picked by number. Each side of the OR uses its own index.',
    sql: `SELECT id, placed_on, status, amount
FROM orders
WHERE placed_on = '2026-07-01' OR id IN (12, 1200, 2399)
ORDER BY id`,
  },
  {
    group: 'Indexes',
    title: 'One week, using an index',
    about: 'Orders and revenue for each day of one week. The index on placed_on lets the database read only that week.',
    sql: `SELECT placed_on, COUNT(*) AS orders, SUM(amount) AS revenue
FROM orders
WHERE placed_on BETWEEN '2026-03-01' AND '2026-03-07'
GROUP BY placed_on
ORDER BY placed_on`,
  },
  {
    group: 'Indexes',
    title: 'One month, hiding the index',
    about: "Counts the orders in March by status. SUBSTR changes each date before it's compared, so the index on placed_on can't help.",
    tryThis: "Change the WHERE line to: WHERE placed_on BETWEEN '2026-03-01' AND '2026-03-31'. The answer stays the same, and the index works again.",
    sql: `SELECT status, COUNT(*) AS orders
FROM orders
WHERE SUBSTR(placed_on, 1, 7) = '2026-03'
GROUP BY status
ORDER BY orders DESC`,
  },
  {
    group: 'Changing data',
    title: 'Refund old cancelled orders',
    about: 'Marks cancelled orders from before March as refunded. Nothing changes until you press Run query.',
    sql: `UPDATE orders
SET status = 'refunded'
WHERE status = 'cancelled' AND placed_on < '2026-03-01'`,
  },
  {
    group: 'Changing data',
    title: 'Delete the orders of one city',
    about: 'Removes every order placed by customers in Kolkata. Nothing changes until you press Run query.',
    sql: `DELETE FROM orders
WHERE customer_id IN (
  SELECT id FROM customers WHERE city = 'Kolkata'
)`,
  },
]
