# Step 05 notes

Live MCP URL: https://learn-mcp-step-05.shoaib76.workers.dev/mcp

Done when: the server reads Stockroom's sales from a 3NF database on Neon, built by numbered migrations from a flat spreadsheet, and Claude and ChatGPT can explain the schema, answer business questions and show why the spreadsheet was a problem, with every answer limited to the signed-in user's company.

## What I built

The step 4 server (Better Auth sign-in, companies and roles), now with a real business database.

- **Sales data** lives in **Neon Postgres**. Sign-in data stays in **D1** (a new database, `learn-mcp-step-05-auth`, so step 4 stays untouched).
- The KV notes tools from steps 2 to 4 are gone. In their place are three **read-only** tools:
  - `describe_schema`: the tables, columns and keys, and how many rows my company has.
  - `answer_business_question`: one of ten fixed questions (monthly revenue, top products, best customers and more), with optional dates.
  - `compare_designs`: the same question asked of the old flat spreadsheet and of the new tables, with the anomalies written out.
- `list_company_members` (admins only) stays from step 4.
- **No SQL from the model.** Every tool runs SQL that I wrote and reviewed. The model only picks a question by name. Values go in as parameters (`$1`, `$2`), never pasted into the SQL text.
- **Every row belongs to a company** (`org_id`). The company comes from the verified token, never from a tool argument.

### Neon branches

| Branch | Used by | Connection string in |
| --- | --- | --- |
| `production` | nothing (Neon's empty default branch) | |
| `step-05` | the deployed Worker | `wrangler secret put DATABASE_URL`, and `DEPLOY_DATABASE_URL` in `.dev.vars` for the `--remote` scripts |
| `dev` (from `step-05`) | `npm run dev` and my experiments | `DATABASE_URL` in `.dev.vars` |

Step 6 will make its own branch from `step-05`, so a later change never breaks this step while it is graded.

### Driver and migrations

- **Driver: `@neondatabase/serverless`** in HTTP mode. Each query is one HTTPS request to Neon, so the Worker opens, keeps and closes nothing, and keeps no data in memory.
- **Migrations:** numbered SQL files in `db/migrations/`. `npm run db:migrate` runs each file once, in order, inside a transaction, and records it in the table `schema_migrations`. Running it again skips files that already ran.

## Words to know

- **Table:** a list of things of one kind, like `customers`.
- **Row:** one thing in that list, like one customer.
- **Column:** one fact about every row, like `city`.
- **Primary key:** the column (or columns) that names exactly one row. In `orders` it is `(org_id, order_id)`: which company, and which order inside that company.
- **Foreign key:** a column that points to a row in another table. `orders.customer_id` points to `customers`. The database refuses an order for a customer that does not exist.
- **One-to-many:** one customer has many orders; each order has one customer.
- **Many-to-many:** an order holds many products, and a product is in many orders. The table `order_items` sits in the middle and links them.

## The flat spreadsheet and its problems

Stockroom's sales history arrived as one sheet, `staging.flat_sales`: one row per order line, with the customer's name, email and city and the product's name, category and prices copied onto every row (484 rows, 244 orders, December 2025 to November 2026).

`npm run db:sql -- scripts/anomalies.sql` shows the three classic problems. It runs inside a transaction that ends with `ROLLBACK`, so it saves nothing.

1. **Update anomaly.** A fact stored on many rows can be changed on some and missed on others. Karachi Foods says *Karachi* on 87 rows and *Lahore* on 10 rows: in October someone copied the wrong city.
2. **Insert anomaly.** You cannot store one fact without inventing another. A new product, *Pink Salt 1kg*, cannot be added until someone orders it, because every row needs an order number, a date and a customer.
3. **Delete anomaly.** Deleting one fact deletes another by accident. Hunza Organics ordered once (SO-0244). Delete that order and the customer's name, email and city are gone too.

## First normal form (1NF): one value per cell

- **Rule:** every cell holds one value, and there are no repeating groups.
- **What broke it:** 3 rows hold several products in one cell, for example `product_name = 'Black Tea 950g, Green Tea 100 bags'` and `quantity = '3, 2'`. SQL cannot add up `'3, 2'`.
- **Fix (`0002_first_normal_form.sql`):** `staging.sales_1nf`, one row per product per order, with real number types. Key: `(org_id, order_no, line_no)`. The test suite checks that every unit sold is still there after the split.

## Second normal form (2NF): depend on the whole key

- **Rule:** when the key has several columns, every other column must depend on the whole key, not on part of it.
- **What broke it:** in `sales_1nf` the key is `(org_id, order_no, line_no)`, but `order_date`, `customer_name`, `customer_email` and `customer_city` depend only on `(org_id, order_no)`. They are facts about the order, not about one line, so a 3-line order stored them 3 times.
- **Fix (`0003_second_normal_form.sql`):** split into `staging.orders_2nf` (one row per order) and `staging.order_lines_2nf` (one row per line, with a foreign key back to its order).

## Third normal form (3NF): no fact depends on a non-key column

- **Rule:** no column may depend on another column that is not the key.
- **What broke it:**
  - in `orders_2nf`, `customer_name` and `customer_city` depend on `customer_email`, not on the order. That is exactly how Karachi Foods got two cities;
  - in `order_lines_2nf`, `category` and `list_price` depend on `product_name`, not on the line.
- **Fix (`0004_third_normal_form.sql`):** every fact goes into the table it describes, once: `categories`, `customers`, `products`, `orders`, `order_items`.
- **Choosing between conflicting copies:** where the spreadsheet disagreed with itself, I kept the value most rows use (`mode()`): Karachi Foods is in *Karachi*, and the customer is called *Indus Traders*, not *Indus Traders Ltd*. On a real project I would ask the client.
- **The company in every key** (book lesson 19.7): `org_id` is part of every primary key and every foreign key, for example `FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)`. So an order can never point at another company's customer, even by mistake.
- **Rules the database enforces:** `NOT NULL` on every column, `UNIQUE (org_id, email)` for customers, `UNIQUE (org_id, name)` for products and categories, `UNIQUE (org_id, order_no)` for orders, and `CHECK`s such as `quantity > 0`, `unit_price >= 0` and an email that contains `@`.

## The copy we keep on purpose

`order_items.unit_price` looks like a copy of `products.list_price`, which 3NF would remove. I keep it, because it is a **different fact**: the price the customer actually paid that day. Basmati Rice went from 12.50 to 13.75 on 1 June 2026, and some orders got 10% off. If invoices read today's list price, last year's totals would change every time the price list changes. `answer_business_question` with `sold_vs_list_price` shows both prices side by side.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "has lines"
    products   ||--o{ order_items : "appears in"

    categories {
        text org_id PK
        bigint category_id PK
        text name "unique per company"
    }
    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email "unique per company"
        text city
    }
    products {
        text org_id PK
        bigint product_id PK
        bigint category_id FK
        text name "unique per company"
        numeric list_price "today's price"
    }
    orders {
        text org_id PK
        bigint order_id PK
        text order_no "unique per company"
        bigint customer_id FK
        date order_date
    }
    order_items {
        text org_id PK
        bigint order_id PK
        int line_no PK
        bigint product_id FK
        int quantity "more than 0"
        numeric unit_price "price paid (copy on purpose)"
    }
```

## Commands for this step

Run them inside `step-05-relational-databases`.

| Command | What it does |
| --- | --- |
| `npm run db:migrate` | Applies the migrations to the Neon `dev` branch |
| `npm run db:migrate:remote` | Applies them to the `step-05` branch, before deploying |
| `npm run db:seed -- <email>` | Copies the sample sales into the company of that (local) account |
| `npm run db:seed -- <email> --remote` | The same for an account on the deployed Worker |
| `npm run db:sql -- scripts/anomalies.sql` | Shows the update, insert and delete anomalies (saves nothing) |
| `npm run auth:migrate:local` / `auth:migrate:remote` | Creates the sign-in tables in D1 |
| `npm test` | 48 tests, on PGlite (Postgres in memory) with the same migrations |

## Prompts to try in Claude and ChatGPT

1. "Explain how my Stockroom sales database is organized: the tables, the keys and how they link."
2. "Who were my three best customers last month?"
3. "Show me revenue per month for the last six months."
4. "Which products sell the least?"
5. "Why did the old spreadsheet give Karachi Foods two different cities?"

## Test results

Migrations: ran on the `dev` branch, then again to check they skip (all 5 skipped), then on the `step-05` branch. `scripts/anomalies.sql` showed all three anomalies on `dev` and rolled back.

**Claude** (connector "Stockroom step 05", account John, sample data copied with `npm run db:seed -- john@example.com --remote`), see `claude.png`:
- "Explain how my Stockroom sales database is organized." used `describe_schema`: 5 tables (5, 16, 13, 244 and 488 rows), the keys, `org_id` in every key and the price kept on purpose.
- "Who were my three best customers last month?" used `answer_business_question` (best_customers, November 2026): Karachi Foods $502.75, Indus Traders $360.65, Lahore Mart $245.90.
- "Why did the old spreadsheet give Karachi Foods two different cities?" used `compare_designs` (customer_cities): 87 rows Karachi, 10 rows Lahore, an update anomaly; the customers table stores Karachi once.

**ChatGPT** (custom MCP server, same account John, same company), see `chatgpt.png`:
- "Explain how my Stockroom sales database is organized." used `describe_schema`: the same 5 tables and counts, both schemas (`public` and `staging`), an ER diagram with `org_id` in every primary key, and the price kept on purpose.
- "Who were my three best customers last month?" used `answer_business_question`: the same three customers and amounts as in Claude (November 2026).

## What this step taught me

- A flat spreadsheet repeats facts, and repeated facts drift apart (two cities, two names). Normal forms put each fact in one place.
- Not every repeat is a mistake: the price paid on an order line is a different fact from today's list price, so it is kept on purpose.
- Putting `org_id` in every primary and foreign key makes the database itself refuse a row that points at another company's data.
- Tools should run fixed, reviewed SQL with parameters. The model picks a question; it never writes SQL.
- For step 6: the Worker connects with Neon's HTTP driver as the database owner. Step 6 adds Hyperdrive, a role without `BYPASSRLS` and row-level security.

## End-of-step review

Checked on 2026-12-04, before the commit: 48 tests pass, the type check passes, every item in the README's submission checklist is covered, and no connection string or `.dev.vars` is in the files to commit.

| Area | Grade | Evidence |
| --- | --- | --- |
| Correctness | 9.5 / 10 | The tests run the real migrations on a real Postgres (PGlite) and check every step: nothing lost in 1NF, the same revenue in 3NF, all 10 questions, the 4 comparisons. The same migrations ran cleanly on two Neon branches, and Claude and ChatGPT gave the same, correct numbers. |
| Security and tenant isolation | 9.5 / 10 | The company comes only from the verified token. Every query takes it as `$1`. `org_id` is in every primary and foreign key. The model can only pick fixed questions, never send SQL. Tests prove an empty company sees no rows and a company id slipped into the arguments is ignored. |
| Clarity | 9.5 / 10 | Each migration explains the rule it applies and the columns that broke it. Each file starts with what it does and why. |

Known gaps, left for step 6 on purpose:
- The Worker connects to Neon as the database owner, and there is no row-level security yet. Step 6 adds a role without `BYPASSRLS`, row-level security and Hyperdrive.
- The automated tests use PGlite instead of Neon's HTTP driver, so the driver itself was checked by hand, on the live server.
