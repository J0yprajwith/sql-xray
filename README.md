# SQL X-Ray

Write a SQL query and watch a database optimize it, one step at a time. Use the sample data, or open your own database.

**Try it: [sql-xray.vercel.app](https://sql-xray.vercel.app)**

![The first question on the page: the SQL, its answer, how much work the optimizer saved, and the plan](docs/start.png)

Under the page is a small database engine, written from scratch in TypeScript: a parser, B+ tree indexes, a cost-based optimizer and an executor. It uses no database or SQL library, and everything runs in the browser.

After every optimization step the plan is **actually run**, so the numbers you see are measured. The four-table example below starts at 14,200,306 row operations and ends at 4,074. Add the index the page suggests and it drops to 620.

![A four-table query as written: 14.2 million row operations, with the most expensive join circled in red](docs/as-written.png)

## What you can do

- **Start from a question.** There are two sample databases, a food delivery company and a bank. Short questions come first, from finding one order to joining and grouping, and each says in plain English what the SQL does
- **Look inside any table**, or write your own query. The syntax of SQLite, PostgreSQL, MySQL and SQL Server all works for the common things
- **Run a whole script**, with several statements and a `;` after each
- **Step through the optimizer** and see what each rule changed, why that was safe, and what it saved
- **Click any box in the plan** to see what it does in plain words, what databases call it, and how its real row count compares with the optimizer's estimate
- **Add or drop an index** by tapping a column, and see the plan change
- **Change the data** with `INSERT`, `UPDATE` and `DELETE`, and see why every extra index makes writing slower
- **Open your own database:** a SQLite file, an export from PostgreSQL, MySQL, MariaDB or SQL Server, an Excel workbook, CSV, JSON, or a zip of those. It's read in the browser and isn't sent anywhere
- **Get starter questions for it.** The page works out how your tables are linked and writes questions that fit them
- **Get index advice.** The engine tries every index that could help your query and reports the ones that cut the work
- **Switch an optimization off** to find out what it was worth
- **Make mistakes.** Errors say what's wrong and where, and one tap makes the correction: `customers has no column called nme. Did you mean name?`
- **Keep your work.** Copy an answer or download it as CSV, share a link to a query, and find your latest queries in the list

## Run it

You need [Node.js](https://nodejs.org) 22.18 or newer. These commands are the same in PowerShell, Git Bash and any other terminal.

```bash
npm install
npm run dev
```

Then open the address it prints. To see a query's plans in the terminal instead:

```bash
npm run explain -- "SELECT city, COUNT(*) AS n FROM customers GROUP BY city ORDER BY n DESC"
```

## How it works

```mermaid
flowchart LR
    SQL --> Lexer --> Parser --> Binder["Binder<br/>names and types"]
    Binder --> Plan["Plan as written"]
    Plan --> Optimizer["Optimizer<br/>10 rules"]
    Stats["Statistics<br/>histograms, common values"] --> Optimizer
    Optimizer --> Executor
    Indexes["B+ trees"] --> Executor
    Executor --> Rows["Rows and measured work"]
```

| Rule | What it does |
|---|---|
| Work out constants | `amount > 5 * 100` becomes `amount > 500`, and `1 = 0` means no table is read at all |
| Flatten subqueries | Turns `EXISTS`, `IN` and one-aggregate-per-row subqueries into joins, runs the rest once where it can, and removes the edges around subqueries in `FROM` |
| Simplify outer joins | Turns an outer join into a plain JOIN when a later filter would drop the unmatched rows anyway |
| Filter early | Moves each condition down to the first place its columns exist, without breaking outer joins, `HAVING` or window functions |
| Use indexes | Replaces a full read with a B+ tree range scan, or one lookup per value for `IN`, or one scan per part for `OR`, when the estimate says it's cheaper |
| Pick join algorithms | Chooses between nested loop, hash join and index join by cost |
| Reorder joins | Dynamic programming over sets of tables, the method from [Selinger et al., 1979](https://doi.org/10.1145/582095.582099) |
| Skip the sort | Reads a table through an index that's already in the right order, backwards for `DESC`, and stops early for `LIMIT`. If the sorted table comes later in the query, it looks for the best join order that starts there |
| Keep only the top rows | ORDER BY with LIMIT keeps a small heap instead of sorting everything |
| Drop unused columns | Leaves columns behind when nothing above needs them |

The executor is push-based. Each operator passes rows to the next one, and a `false` coming back stops everything upstream, which is how LIMIT ends a query early.

Estimates come from per-column statistics: the number of distinct values, the most common values, and a 32-bucket histogram.

### Subqueries

As written, a subquery runs again for every row around it. For "orders far above that customer's average", that means reading the whole orders table 2,400 times:

![The subquery hangs off the side of the plan and reads 5.76 million rows](docs/subquery.png)

The optimizer rewrites it as one pass that works out every customer's average, joined back to the orders. That takes the query from 11,560,215 row operations to 12,632.

The details are easy to get wrong, so they get the most tests:

- `x NOT IN (…)` is never true if the list has a NULL, which a join can't express. It only becomes a join when neither side can be NULL.
- `COUNT(*)` over no rows is 0, but a LEFT JOIN with no match gives NULL. The rewrite puts the 0 back.
- A join isn't always better. For a single customer with an index on orders, running the subquery is cheaper, so each rewrite is priced and only kept if it pays.

### Changing data

`INSERT`, `UPDATE` and `DELETE` are planned and optimized like any query. While you step through the plan nothing changes, because each step only works out what it *would* do. The change is made once, when you press Run query, and only if it keeps to the table's `PRIMARY KEY`, `UNIQUE`, `NOT NULL` and `CHECK` rules. Every index is then updated entry by entry, and nodes of the B+ tree split, borrow and merge as they fill up and empty.

### How work is counted

Time in a browser is noisy, so the engine counts **row operations**. The number is the same on every machine and every run.

| Operator | Row operations |
|---|---|
| Full read | one per row in the table |
| Index scan or lookup | one per tree level, plus one per entry read |
| Nested loop | one per pair compared. Semi and anti joins stop at the first match |
| Hash join | one per row on each side, plus one per candidate match |
| Subquery | one per row coming in, plus the work of every time it runs |
| Filter, group, distinct, `INTERSECT`, `EXCEPT` | one per row coming in |
| Window functions | one per row, one per comparison to sort them, and one per row read again for a sliding frame |
| Sort, top rows | one per comparison |
| Recursive query | one per row found, and one per row read back in the next round |
| Insert, update, delete | one per row, plus a walk down the tree and a write for every index entry that comes or goes |
| Output columns, stop after N | none |

This is a model of an in-memory engine. A real database also has disk pages, caches and parallel workers to think about, so treat the numbers as a way to compare plans, not as a prediction of query time.

### Opening other databases

The readers are written from scratch too, like the rest:

- **SQLite files** are read byte by byte: pages, B-trees, records, overflow chains, `WITHOUT ROWID` tables and all three text encodings.
- **SQL exports** go through a reader that understands `pg_dump`, `mysqldump`, `sqlite3 .dump` and SQL Server scripts. It reads the statements that make and fill tables, hands `UPDATE`, `DELETE`, `ALTER TABLE` and `INSERT … SELECT` to the engine, loads the views, and steps over functions, triggers and settings.
- **Excel workbooks** are unzipped and each sheet becomes a table. Dates are recognised by their number format, and a title above the table is left out.
- **CSV files** are often untidy, so amounts such as `₹1,23,456.50` become numbers and dates such as `18/03/2025` become `2025-03-18`, but only when every value in the column agrees. Short rows, stray commas and missing column names are dealt with. The page lists everything it changed.
- **Names** such as `Order Details` become `order_details`, so they work without quotes. The old way of writing them still works in `"quotes"`, `` `backticks` `` and `[brackets]`.
- **Links between tables** come from the foreign keys in the file. If there are none, a column like `customer_id` is matched to `customers.id`, but only when at least 90% of the values it checks are really there.

A page can't connect to a running database server, so it needs a file. It keeps up to 50,000 rows of each table and says so when it leaves some out. It also says which statements and views it couldn't use.

| Database | How to make the file |
|---|---|
| SQLite | Open the `.db` or `.sqlite` file itself |
| PostgreSQL | `pg_dump -f mydb.sql mydb` |
| MySQL, MariaDB | `mysqldump --result-file=mydb.sql mydb` |
| SQL Server | In Management Studio: Tasks, Generate Scripts, then *Schema and data* |
| Excel | Open the `.xlsx` file itself |
| Others | Save each table as CSV and open them together |

## Results

Every example for the food delivery data, measured with the default indexes (`npm run explain` prints the plans of any query):

| Query | As written | Optimized | Less work |
|---|---:|---:|---:|
| Gold members who spent the most on one order | 5,421,242,900 | 13,250 | 409,150× |
| Latest orders, without sorting | 1,227,872 | 53 | 23,167× |
| Four tables, written badly | 14,200,306 | 4,074 | 3,486× |
| Best-selling dishes for Gold members | 12,639,491 | 5,956 | 2,122× |
| What happened to order 1200? | 4,800 | 4 | 1,200× |
| Orders far above that customer's average | 11,560,215 | 12,632 | 915× |
| Delete the orders of one city | 2,267,485 | 7,489 | 303× |
| Who placed the biggest orders in Jamshedpur? | 1,205,373 | 5,376 | 224× |
| Refunds on every day of a week, zeros included | 19,239 | 113 | 170× |
| Two indexes for one OR | 4,811 | 32 | 150× |
| Customers who never ordered | 665,557 | 6,356 | 105× |
| A LEFT JOIN that isn't one | 149,118 | 3,288 | 45× |
| One week, using an index | 4,866 | 120 | 41× |
| Best two restaurants for each cuisine | 197,471 | 7,129 | 28× |
| Revenue by cuisine | 198,956 | 8,359 | 24× |
| Which city brings in the most money? | 198,961 | 8,773 | 23× |
| Refund old cancelled orders | 4,834 | 440 | 11× |
| Daily revenue with a 7-day average | 5,418 | 813 | 6.7× |
| What are the five biggest orders? | 27,338 | 4,921 | 5.6× |
| Which customers live in Jamshedpur? | 1,004 | 504 | 2.0× |
| One month, hiding the index | 5,032 | 2,632 | 1.9× |
| Top restaurants and cyclists in every city | 365 | 202 | 1.8× |
| Cities with customers but no top-rated restaurant | 1,178 | 1,098 | 1.1× |

The first one has a subquery inside a subquery, so as written its work multiplies twice. The page stops any plan at 25 million row operations and says so. Not every query has much to gain, as the last few show.

Two of these filter on the same indexed column. `placed_on BETWEEN …` can use its index, but `SUBSTR(placed_on, 1, 7) = …` hides it.

![The same query after optimization: the joins run in a new order and use indexes](docs/optimized.png)

## How it's tested

An optimizer bug is easy to miss: the query still runs, it just quietly returns the wrong rows. So the main test uses **SQLite as the referee**.

It writes random queries that mix joins of every kind, nested and correlated subqueries, recursion, `UNION`, window functions, dates, grouping, NULLs and `LIMIT`, and runs each one in both engines. Here it runs once after *every* optimization step, with random indexes and with random rules switched off, so a wrong answer points straight at the rule that caused it.

```bash
npm test
```

`npm test` checks 1,500 random queries. A longer run of 20,000 queries, which came to 80,970 plans, found no mismatches. (It skipped 84 unoptimized plans that would have taken too long.)

Changes to data get the same treatment. 1,200 random inserts, updates and deletes run in both engines, half of them on tables with primary keys. Both have to turn down the same ones, and after each the tables have to be identical and every index has to match its table.

Functions that SQLite doesn't have, such as `DATE_TRUNC` and `DATE_FORMAT`, were compared with real servers: about 1,300 expressions in PostgreSQL 16 and MariaDB 10.11. A selection of them, with the answers those servers gave, is part of the tests.

The file readers are checked against the real thing. SQLite makes more than 60 files full of random values, and every row has to read back the same. The PostgreSQL and MariaDB exports in `tests/files` came from real servers and hold names and values picked to cause trouble. The SQL Server script is a short one written by hand, so that format is tested the least. 400 damaged files have to be turned away, without a crash or an endless loop. Every question the page writes for a database also runs in SQLite, and the answers have to match.

To do a longer run yourself:

```bash
# Git Bash, macOS, Linux
FUZZ=10000 SEED=5 npm test
```

```powershell
# PowerShell
$env:FUZZ=10000; $env:SEED=5; npm test
```

The tests are tested too. `npm run plant-bugs` puts 57 bugs into copies of the project, one at a time, such as a hash join that matches NULL with NULL. The suite catches all 57.

## What it supports

- **Queries:** `SELECT`, `DISTINCT`, `WHERE`, `GROUP BY` with `ROLLUP`, `CUBE` and `GROUPING SETS`, `HAVING`, `ORDER BY` with `NULLS FIRST` and `LAST`, `LIMIT`, `OFFSET`, `TOP`, `FETCH FIRST`, `VALUES`
- **Joins:** `JOIN`, `LEFT`, `RIGHT`, `FULL`, `CROSS` and `NATURAL JOIN`, with `ON` or `USING`
- **Subqueries:** as a value, in `FROM`, in `ON`, and with `IN` and `EXISTS`, nested and correlated
- **`WITH` and `WITH RECURSIVE`**
- **Combining results:** `UNION`, `UNION ALL`, `INTERSECT`, `EXCEPT`
- **Aggregates:** `COUNT`, `SUM`, `AVG`, `MIN`, `MAX`, `GROUP_CONCAT` or `STRING_AGG`, `STDDEV`, `VARIANCE`, `MEDIAN` and `PERCENTILE_CONT`, with `DISTINCT` and `FILTER`
- **Window functions:** `ROW_NUMBER`, `RANK`, `DENSE_RANK`, `PERCENT_RANK`, `CUME_DIST`, `NTILE`, `LAG`, `LEAD`, `FIRST_VALUE`, `LAST_VALUE`, `NTH_VALUE` and every aggregate, with `ROWS`, `RANGE` and `GROUPS` frames and named windows
- **Expressions:** `CASE`, `CAST`, `IN`, `BETWEEN`, `LIKE … ESCAPE`, `ILIKE`, `REGEXP`, `IS DISTINCT FROM`, `(a, b) IN (…)`, `= ANY (…)`, `::` casts, `INTERVAL`, and more than 100 function names for text, numbers and dates, as those databases spell them
- **Changing data:** `INSERT`, `UPDATE` and `DELETE`, also with a second table, `TRUNCATE`, `CREATE TABLE` with keys, defaults and checks, `CREATE TABLE … AS`, `ALTER TABLE`, `CREATE VIEW`, `CREATE INDEX` and `DROP`

It follows SQLite's rules for NULLs, integer division, dates and case-insensitive `LIKE`. It's stricter than SQLite about types: comparing a column of text with a number is an error here, not a guess. Weeks are counted the ISO 8601 way, which isn't what `WEEK()` does in MySQL.

SQL is a very large language, and this is not all of it. These are left out:

- Transactions, triggers, stored procedures and variables
- Foreign keys are read but not enforced, the way SQLite does it by default
- An index covers one column, and an index on several uses the first
- Whole numbers past 9,007,199,254,740,991, which JavaScript can't hold exactly
- `RANDOM()`, because each plan would get a different answer and they couldn't be compared
- `DISTINCT ON`, `LATERAL`, `QUALIFY`, `PIVOT`, `MERGE`, `ON CONFLICT`, `RETURNING` and arrays

The common ones among these get a message that says what to write instead.

## Where things are

```
src/engine/   the database: lexer, parser, dialect, binder, btree, catalog, rules, estimate, optimizer, flatten, executor, window, functions, dates
src/data/     the sample data (a made-up food delivery company and bank), example queries, and the readers for SQLite, SQL, Excel, CSV and JSON files
src/ui/       the page, in React. The engine runs in a web worker, so slow plans don't freeze it
tests/        SQLite comparison for queries and changes, B+ tree checks, optimizer, dialect, table rule, file reader and error message tests
scripts/      the terminal version of the page, and the bug planter
```

React is the only runtime dependency, and the engine doesn't use it.

## License

[MIT](LICENSE)
