# SQL X-Ray

Write a SQL query and watch a database optimize it, one step at a time.

![A four-table query as written: 14.2 million row operations, with the most expensive join circled in red](docs/as-written.png)

Under the page is a small database engine, written from scratch in TypeScript: a parser, B+ tree indexes, a cost-based optimizer and an executor. It uses no database or SQL library, and everything runs in the browser.

After every optimization step the plan is **actually run**, so the numbers you see are measured. The example above starts at 14,200,306 row operations and ends at 4,074. Add the index the page suggests and it drops to 620.

## What you can do

- **Step through the optimizer** and see what each rule changed, why that was safe, and what it saved
- **Click any operator** to see what it does, and how its real row count compares with the optimizer's estimate
- **Add or drop an index** by tapping a column, and see the plan change
- **Get index advice.** The engine tries every index that could help your query and reports the ones that cut the work
- **Switch a rule off** to find out what it was worth
- **Make mistakes.** Errors say what's wrong and where: `customers has no column called nme. Did you mean name?`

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
    Plan --> Optimizer["Optimizer<br/>8 rules"]
    Stats["Statistics<br/>histograms, common values"] --> Optimizer
    Optimizer --> Executor
    Indexes["B+ trees"] --> Executor
    Executor --> Rows["Rows and measured work"]
```

| Rule | What it does |
|---|---|
| Work out constants | `amount > 5 * 100` becomes `amount > 500`, and `1 = 0` means no table is read at all |
| Simplify outer joins | Turns a LEFT JOIN into a JOIN when a later filter would drop the unmatched rows anyway |
| Filter early | Moves each condition down to the first place its columns exist, without breaking LEFT JOIN or HAVING |
| Use indexes | Replaces a full read with a B+ tree range scan when the estimate says it's cheaper |
| Pick join algorithms | Chooses between nested loop, hash join and index join by cost |
| Reorder joins | Dynamic programming over sets of tables, the method from [Selinger et al., 1979](https://doi.org/10.1145/582095.582099) |
| Keep only the top rows | ORDER BY with LIMIT keeps a small heap instead of sorting everything |
| Drop unused columns | Leaves columns behind when nothing above needs them |

The executor is push-based. Each operator passes rows to the next one, and a `false` coming back stops everything upstream, which is how LIMIT ends a query early.

Estimates come from per-column statistics: the number of distinct values, the most common values, and a 32-bucket histogram.

### How work is counted

Time in a browser is noisy, so the engine counts **row operations**. The number is the same on every machine and every run.

| Operator | Row operations |
|---|---|
| Full read | one per row in the table |
| Index scan or lookup | one per tree level, plus one per entry read |
| Nested loop | one per pair compared |
| Hash join | one per row on each side, plus one per candidate match |
| Filter, group, distinct | one per row coming in |
| Sort, top rows | one per comparison |
| Output columns, stop after N | none |

This is a model of an in-memory engine. A real database also has disk pages, caches and parallel workers to think about, so treat the numbers as a way to compare plans, not as a prediction of query time.

## Results

Every example in the page, measured with the default indexes (`npm run explain` prints the first):

| Query | As written | Optimized | Less work |
|---|---:|---:|---:|
| Four tables, written badly | 14,200,306 | 4,074 | 3,486× |
| Best-selling dishes for Gold members | 12,639,491 | 5,956 | 2,122× |
| Customers who never ordered | 1,205,402 | 10,711 | 113× |
| A LEFT JOIN that isn't one | 149,118 | 3,288 | 45× |
| One week, using an index | 4,866 | 120 | 41× |
| Revenue by cuisine | 198,956 | 8,359 | 24× |
| One month, hiding the index | 5,032 | 2,632 | 1.9× |

Two of these filter on the same indexed column. `placed_on BETWEEN …` can use its index, but `SUBSTR(placed_on, 1, 7) = …` hides it.

![The same query after optimization: the joins run in a new order and use indexes](docs/optimized.png)

## How it's tested

An optimizer bug is easy to miss: the query still runs, it just quietly returns the wrong rows. So the main test uses **SQLite as the referee**.

It writes random queries with joins, outer joins, NULLs, grouping, DISTINCT, CASE and LIMIT, and runs each one in both engines. Here it runs once after *every* optimization step, with random indexes and with random rules switched off, so a wrong answer points straight at the rule that caused it.

```bash
npm test
```

`npm test` checks 1,500 random queries. A longer run of 30,000 queries, which came to 107,249 plans, found no mismatches. To do a longer run yourself:

```bash
# Git Bash, macOS, Linux
FUZZ=10000 SEED=5 npm test
```

```powershell
# PowerShell
$env:FUZZ=10000; $env:SEED=5; npm test
```

The tests are tested too. `npm run plant-bugs` puts 16 bugs into copies of the engine, one at a time, such as a hash join that matches NULL with NULL. The suite catches all 16.

## What it supports

`SELECT`, `DISTINCT`, `JOIN`, `LEFT JOIN`, `CROSS JOIN`, `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY`, `LIMIT`, `OFFSET`, `CASE`, `CAST`, `IN`, `BETWEEN`, `LIKE`, `IS NULL`, `COUNT`, `SUM`, `AVG`, `MIN`, `MAX`, `UPPER`, `LOWER`, `LENGTH`, `SUBSTR`, `ABS`, `ROUND` and `COALESCE`, with SQLite's rules for NULLs, integer division and case-insensitive `LIKE`. It's stricter than SQLite about types: comparing text with a number is an error here, not a guess.

Not yet: subqueries, `UNION`, window functions, `RIGHT` and `FULL JOIN`, and anything that changes data. Two known gaps in the optimizer: `IN (…)` doesn't use an index, and indexes aren't used to skip a sort.

## Where things are

```
src/engine/   the database: lexer, parser, binder, btree, catalog, estimate, optimizer, executor
src/data/     the sample data (a made-up food delivery company) and example queries
src/ui/       the page, in React. The engine runs in a web worker, so slow plans don't freeze it
tests/        SQLite comparison, B+ tree checks, optimizer and error message tests
scripts/      the terminal version of the page, and the bug planter
```

React is the only runtime dependency, and the engine doesn't use it.

## License

[MIT](LICENSE)
