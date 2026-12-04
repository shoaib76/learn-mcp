# Step 06 notes

Live MCP URL: https://learn-mcp-step-06.shoaib76.workers.dev/mcp

Done when: the step 5 sales server reaches Neon through Hyperdrive as a least-privilege role, pages through orders, gives sales summaries and records new orders in one transaction, and Postgres itself (row-level security) keeps each company's rows apart, proved by a data matrix that caught three planted bugs. It works in Claude and in ChatGPT.

## What I built

The step 5 server (Better Auth sign-in, companies and roles, sales data on Neon), made ready for real clients:

- **Hyperdrive** in front of Neon. The Worker uses the standard Postgres driver (`pg`) through Hyperdrive's pool, with **query caching off**.
- **Two database roles.** The owner (`neondb_owner`) runs migrations and scripts. The Worker logs in as **`stockroom_app`**, which can read and write business rows but cannot change the schema, cannot `TRUNCATE` and cannot skip row-level security.
- **Row-level security** forced on all nine tables that hold company rows (the five business tables and the four staging tables).
- **`forTenant`**: the one helper that opens a transaction, sets the company with `set_config('app.tenant_id', $1, true)` and runs the tool's queries. Every tool uses it.
- **Four new tools**:
  - `list_orders`: newest first, filters (dates, customer, product), cursor pages, and the total on the first page.
  - `get_order`: one order with its lines.
  - `get_sales_summary`: orders, revenue and average order value, broken down by month, product or customer. It reuses `answer_business_question`'s queries.
  - `create_order`: the first tool that writes. It checks everything, then saves the order and all its lines in **one transaction**, at today's list price.
- The step 5 tools (`describe_schema`, `answer_business_question`, `compare_designs`, `list_company_members`) stay, now through `forTenant` too.
- A new D1 database, `learn-mcp-step-06-auth`, so step 5's logins stay untouched.

## Words to know

- **Connection pooling:** keeping a few database connections open and lending them to requests, instead of opening a new one each time. Opening one to Neon takes several round trips (network, TLS, login); borrowing one is almost free.
- **Hyperdrive:** Cloudflare's pool for Postgres, kept near the database. The Worker asks Hyperdrive for a connection.
- **Role:** a database login with its own rights.
- **Least privilege:** give a role only the rights it needs. `stockroom_app` can `SELECT`, `INSERT`, `UPDATE` and `DELETE` business rows, and nothing else.
- **`BYPASSRLS`:** a role setting that skips row-level security. On Neon, `neondb_owner` has it (I checked: `rolbypassrls = true`). That is why the Worker must never log in as the owner.
- **Transaction:** a group of SQL statements that all succeed or all fail. `BEGIN` starts it, `COMMIT` saves it, `ROLLBACK` throws it away.
- **Row-level security (RLS):** rules (policies) inside Postgres that decide which rows a query may see and write.
- **`USING`:** which existing rows a query may see, update or delete.
- **`WITH CHECK`:** which new or changed rows a query may write.
- **Forced RLS:** `FORCE ROW LEVEL SECURITY` makes the rules apply to the table's owner too (unless the owner has `BYPASSRLS`).
- **Failing closed:** with no company set, `current_setting('app.tenant_id', true)` is `NULL`, and `org_id = NULL` is never true, so the query sees nothing.
- **Cursor pagination:** each page ends with a bookmark (the cursor). The next call starts right after it.

## Neon branches

| Branch | Made from | Used by | Owner string in `.dev.vars` | `stockroom_app` string in `.dev.vars` |
| --- | --- | --- | --- | --- |
| `step-05` | `production` | the step 5 Worker (untouched) | (step 5's `.dev.vars`) | |
| `step-06` | `step-05` | the deployed step 6 Worker, through Hyperdrive | `DEPLOY_DATABASE_URL` | `APP_DEPLOY_DATABASE_URL` (given to Hyperdrive) |
| `step-06-dev` | `step-06` | `npm run dev` and my experiments | `DATABASE_URL` | `APP_DATABASE_URL` |

`stockroom_app` has a different random password on each branch. `npm run db:app-role` (and `:remote`) makes it and writes it into `.dev.vars`; I never see or type it.

## How a tool call reaches the database

1. Claude or ChatGPT calls a tool on `/mcp` with a token.
2. `index.ts` checks the token, then checks in D1 that the user is **still** in that company, and reads their role.
3. The tool calls `forTenant(db, identity, work)`:
   ```sql
   BEGIN READ ONLY;                                    -- just BEGIN for create_order
   SELECT set_config('app.tenant_id', $1, true);      -- $1 = the company from the token
   ... the tool's queries, each with WHERE org_id = $1 ...
   COMMIT;
   ```
4. Hyperdrive lends a pooled connection, logged in as `stockroom_app`. Postgres applies the policy to every row.
5. At `COMMIT`, the company setting disappears (`true` = this transaction only), and the connection goes back to the pool clean. The next request, maybe another company's, starts with no company and sees nothing until it sets its own.

**Two guards.** Every query filters `WHERE org_id = $1`, **and** row-level security filters again. The data matrix runs every tool both ways to prove each guard works alone.

## The policy (migrations `0006_connector_role_and_rls.sql` and `0007_policy_for_all_roles.sql`)

On each of the nine tables:

```sql
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON orders FOR ALL
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
```

`NULLIF(..., '')` also turns an empty setting into `NULL`, so a blank company fails closed too.

**For all roles, not only the connector.** Migration 0006 first wrote the policy `TO stockroom_app`. Because `FORCE` holds the table's owner to the policies too, an owner without `BYPASSRLS` would then have no policy at all, and its seed and migration scripts would see nothing. Migration 0007 recreated the policy with no `TO` clause (every role), and rewrote the seed function `copy_demo_data` to set the company itself: it reads the demo rows as company `demo`, then writes them as the new company. `test/seed.test.ts` proves this with a plain role that cannot skip row-level security.

**The connector role is made in SQL, not in the Neon console.** A role made in the console joins `neon_superuser` and gets `BYPASSRLS`, which skips every policy. The role check reads `rolbypassrls` for `stockroom_app` and fails if it is true.

## Gaps that row-level security does not cover (book lesson 19.10), and how I closed each

| Gap | What I did |
| --- | --- |
| Keys and unique rules are checked across all companies | `org_id` is in every primary key, foreign key and unique rule (from step 5). The role check tests the primary keys. |
| "Not found" can tell you a row exists elsewhere | `get_order` and `create_order` give the exact same words for another company's order, customer or product as for one that doesn't exist. The data matrix compares them. |
| Roles and functions that skip RLS | `stockroom_app` has no `BYPASSRLS`, is not a superuser and is in no other role. It can run **no** `SECURITY DEFINER` function, and not even `copy_demo_data` (`REVOKE EXECUTE ... FROM PUBLIC`, and the same as a default for future functions). |
| Views and materialized views | There are none. The role check fails if `stockroom_app` can ever read a view that isn't `security_invoker`, or any materialized view. |
| `TRUNCATE` ignores RLS | Neither role has `TRUNCATE` on any company table (taken from the owner too). The role check looks for it. |
| The SQL itself | The model never sends SQL. All SQL is written by us, and every value is a `$` parameter, the company first. |
| Logs and error messages | A database error logs only `{ event, tool, orgId, code }`. Postgres's message (which can quote a row) is never logged and never shown to the model. |
| Cached answers | Hyperdrive caching is **off** (`--caching-disabled`). A cache keys on the SQL and its parameters, not on `app.tenant_id`, so it could hand one company another company's saved answer, or an old answer right after `create_order`. |

`npm run db:check` (and `db:check:remote`) runs the role check against Neon. It passed on both branches.

## Tests

`npm test`: **146 tests**, all passing, on PGlite (a real Postgres in memory) with the same seven migrations. The Worker's transactions run **as `stockroom_app`**, as in production.

- `sales.test.ts` (32): the step 5 tests, now through `forTenant` and row-level security.
- `orders.test.ts` (17): paging through all 244 orders (5 pages of 50, none repeated or skipped), filters, a refused made-up cursor, `get_order`, summaries that add up, `create_order` (next number, list prices, saved lines), refused bad input with nothing saved, three orders at the same moment getting three numbers, and a transaction that fails half-way leaving nothing behind.
- `auth.test.ts`: the sign-in tests from steps 4 and 5.
- `seed.test.ts` (1): the seed function works for a role held to row-level security.
- `data-matrix.test.ts` (80): the data matrix below.

### The data matrix (book lesson 19.12)

Two companies, A and B. Both get the sample sales, plus "marker" rows in all nine tables with names found nowhere else (B's are "Zeta Secret Traders", "Zeta Secret Saffron 1g" and order SO-9001). If anything of B's ever reaches A, a test fails.

1. **Reads, table by table, as `stockroom_app`:** with no company set, every table shows 0 rows; with A set, every row is A's and all of A's rows are there.
2. **Writes:** A cannot insert a row for B in any business table (refused by `WITH CHECK`), cannot move its own row to B, and its updates and deletes of B's rows change nothing. A's order cannot point at B's customer (foreign key). The connector cannot write to staging, `TRUNCATE`, create a table, turn RLS off, run `copy_demo_data` or read `schema_migrations`.
3. **One shared connection:** 40 transactions in a row, A and B taking turns, each sees only its own company; afterwards, a transaction with no company sees nothing.
4. **The role check** finds no problem.
5. **Every tool (26 calls) as A, twice:** once with row-level security (production), once **without** it (only the code's `WHERE org_id = $1`). Neither run shows anything of B. A still sees its own markers. B's order and an order that doesn't exist get the same "not found"; B's customer and product get the same `create_order` answer as made-up names.
6. B does see its own markers, so the tests above would notice a leak.

### Three planted bugs

I put each bug into the code on purpose, ran `npm test`, wrote down what failed, then took it out again (`npm test` back to all passing).

| # | Planted bug | What caught it |
| --- | --- | --- |
| 1 | **A tool with no `WHERE` clause**: `get_order` looked up `WHERE o.order_no = $2` without `o.org_id = $1` | The data matrix, in the run **without** RLS: `get_order SO-9001 shows nothing of company B` and the identical "not found" test failed (2 failures). With RLS on, the database hid B's order, so that run passed: this is the second guard doing its job. |
| 2 | **A policy without `WITH CHECK`** (on all nine tables) | The **role check** (9 problems, one per table). Interesting: the write tests still passed, because for a `FOR ALL` policy with no `WITH CHECK`, Postgres uses the `USING` rule for writes as well. So I also planted the really dangerous form, `WITH CHECK (true)`: the matrix's write test "A cannot insert a row for B" failed, and so did the role check. |
| 3 | **A query outside `forTenant`**: `list_orders` used `db.transaction(...)` with no company set | 7 failures: the matrix's "A still sees its own rows" and "the markers are real" (with no company set, row-level security shows **nothing**: the bug fails closed instead of leaking), and 5 `list_orders`/`create_order` tests. |

**Which check catches which bug.** There are three kinds of check, and each sees something the others can't:

- The **data matrix with row-level security on** catches bugs that let rows cross companies in the database: `WITH CHECK (true)`, and a query outside `forTenant` (which shows nothing, so "A still sees its own rows" fails).
- It **cannot** catch a tool query with no `org_id` in its `WHERE` (bug 1): row-level security still hides the other company's rows, so nothing leaks and every matrix test passes. That bug is only caught by the **query check**: the same tool calls run as a role that skips row-level security (the "Worker connected as owner" run), where the code's own filter is the only guard.
- The **role check** catches what leaks nothing today but removes a guard: a policy with no `WITH CHECK`, a table not forced, a role with `BYPASSRLS`, a `TRUNCATE` right.

## Commands for this step

Run them inside `step-06-neon-production`.

| Command | What it does |
| --- | --- |
| `npm run db:migrate` / `db:migrate:remote` | Applies the migrations to `step-06-dev` / `step-06` (as the owner) |
| `npm run db:check` / `db:check:remote` | The role check: anything that could skip row-level security? |
| `npm run db:app-role` / `db:app-role:remote` | New random password for `stockroom_app`, saved in `.dev.vars` |
| `npm run hyperdrive:create` | Creates the Hyperdrive config (as `stockroom_app`, `step-06` branch, caching off) |
| `npm run db:seed -- <email> [--remote]` | Copies the sample sales into that account's company |
| `npm run dev` | Local Worker, with Hyperdrive pointed at `step-06-dev` |
| `npm test` | 146 tests |

## How to confirm the requests went through Hyperdrive

- The Worker has no Neon connection string of its own any more: its only way to Postgres is the `HYPERDRIVE` binding (see `wrangler.jsonc`).
- Cloudflare dashboard, **Storage & databases**, **Hyperdrive**, **learn-mcp-step-06**, **Metrics**: the query count goes up after each tool call.
- `npx wrangler hyperdrive get <id>` shows the config, with caching disabled.

## Prompts to try in Claude and ChatGPT

1. "Show me my latest orders." Then "Show me the next page."
2. "List the orders from Karachi Foods in November 2026."
3. "Give me a sales summary by month for 2026." / "Who were my top customers this year?"
4. "Show me order SO-0244."
5. "Record a new order for Karachi Foods: 2 Basmati Rice 5kg and 1 Black Tea 950g." (Check it, say yes, then "Show me that order.")

## Test results

Database setup: migration 0006 ran on `step-06-dev` and `step-06`; `npm run db:check` and `npm run db:check:remote` both said "All good". Logged in as `stockroom_app` on Neon by hand: with no company set it saw 0 orders; with the demo company set it saw 244; inserting another company's row was refused ("new row violates row-level security policy"); `TRUNCATE` and `copy_demo_data` were refused ("permission denied"). A throwaway Worker run with `wrangler dev` proved the `pg` driver works inside the Workers runtime through the local Hyperdrive binding. `npx wrangler hyperdrive get <id>` shows user `stockroom_app`, the direct Neon host and `caching.disabled: true`.

**Claude** (connector "Stockroom step 06", new account John, sample data copied with `npm run db:seed -- john@example.com --remote`), see `claude.png`:
- "Show me my latest orders." showed the 10 newest orders, SO-0244 first. (Claude picked `answer_business_question` with recent_orders here; I then made the tool description point to `list_orders` for browsing.)
- "Show me the next page." used `list_orders`: orders 11 to 20 (SO-0234 to SO-0225), no repeats, "244 orders in total, worth $23,100.25".
- "Give me a sales summary by month for 2026." used `get_sales_summary`: 11 months, 223 orders, $21,004.82, average order $94.19.
- "Record a new order for Karachi Foods: 2 Basmati Rice 5kg and 1 Black Tea 950g." Claude first showed the order (2 x $13.75 and 1 x $7.60, total $35.10) and asked for a yes, as the tool description tells it to.
- "Show me order SO-9999." used `get_order`: not found, as expected.
- "yes": `create_order` saved **SO-0246** (2 Basmati Rice 5kg at $13.75, 1 Black Tea 950g at $7.60, total $35.10). ChatGPT had saved SO-0245 a few minutes before, so Claude got the next number, and it noticed by itself that Karachi Foods now had the same order twice. Both orders are in the `step-06` branch.
- Claude also noticed SO-0246 was dated 4 December while my computer said 3 December: with no date given, the server uses today's date in UTC. I changed the tool description to tell the model to pass the user's own date, and the "not in the future" check now allows one day ahead of UTC, for users east of UTC.

**ChatGPT** (custom MCP server, same account John, same company), see `chatgpt.png`:
- "Show me my latest orders." showed the 10 newest of 244 orders, total revenue $23,100.25.
- "Show me the next page." showed orders 11 to 20 of 244, the same ten as Claude.
- "Record a new order for Karachi Foods: 2 Basmati Rice 5kg and 1 Black Tea 950g." ChatGPT asked to confirm, then `create_order` saved **SO-0245**: 2 Basmati Rice 5kg at $13.75 and 1 Black Tea 950g at $7.60, total $35.10. I checked the `step-06` branch: the order and its 2 lines are there.

## What this step taught me

- A query filter in the code is one guard. Row-level security is a second guard inside the database, so one forgotten `WHERE` doesn't leak another company's rows.
- The company must be set **per transaction** (`set_config(..., true)`). A pooled connection is shared, and a setting that outlives the transaction would carry one company into the next request.
- Least privilege matters: the owner on Neon has `BYPASSRLS`, so the Worker must log in as a role that doesn't.
- A test suite should be tested too: planting bugs on purpose showed which test catches which mistake, and taught me that a `FOR ALL` policy without `WITH CHECK` falls back on `USING`.
- Keyset (cursor) paging stays fast and never skips or repeats rows, unlike `OFFSET`.

## End-of-step review

Checked on 2026-12-04, before the commit: 146 tests pass, the type check passes, the role check passes on both Neon branches, and no connection string, password or `.dev.vars` is in the files to commit (scanned).

Submission checklist (from the README):

| Item | State |
| --- | --- |
| All code is in `step-06-neon-production/` | Done (to be pushed by me in GitHub Desktop) |
| No secrets committed (`.dev.vars.example` only) | Done, scanned |
| Deployed to my own Cloudflare account, `/mcp` works | Done |
| Row-level security forced on every business table; the data matrix passes and caught each planted bug | Done (see "Three planted bugs") |
| Works in Claude | Done |
| Works in ChatGPT | Done |
| `claude.png` and `chatgpt.png` show paging through orders and creating an order | Done |
| The connector role has no `BYPASSRLS`; the data matrix and the query check pass and caught each planted bug | Done |
| Reflection: three lines in my own words at the end of this file | Mine to write (see below) |
| `NOTES.md` starts with the live `/mcp` URL | Done |
| Fork synced, tagged `step-06-done`, pushed, form updated | Mine to do in GitHub Desktop |

| Area | Grade | Evidence |
| --- | --- | --- |
| Correctness | 9.5 / 10 | 146 tests on a real Postgres with the real migrations: paging covers all 244 orders exactly once, summaries add up to the order lines, `create_order` is all-or-nothing and gives unique numbers under concurrency. The same code ran against Neon through Hyperdrive, and Claude and ChatGPT gave the same, correct numbers and saved real orders. |
| Security and tenant isolation | 9.5 / 10 | Two independent guards (the code's `org_id = $1` and forced row-level security as a role without `BYPASSRLS`), each proved alone by the data matrix over all nine tables and all tools. The company comes only from the verified token, set per transaction. Role check on both branches. Three planted bugs each caught. Hyperdrive caching off. Logs hold no rows. |
| Clarity | 9.5 / 10 | One small file per idea (`db.ts`, `tenant.ts`, `orders.ts`), each starting with what it does and why. The migration explains every statement. |

Rounds of improvement after the first build: (0) after the bootcamp updated this step's README, the policy was changed to cover all roles and the seed now sets the company (migration 0007, `seed.test.ts`); (1) a made-up cursor now gets its clear message instead of a general database error; (2) `answer_business_question` now points to `list_orders` for browsing, after Claude picked the wrong tool; (3) the order date rule and description were made time-zone aware, after Claude spotted the UTC date.

Still open, on purpose:
- `create_order` has no "same request twice" protection (an idempotency key), so the model is told to confirm first. Claude did notice the duplicate by itself. Confirmations through elicitation come in step 16.
- The automated tests use PGlite and a role switch instead of a real login through Hyperdrive. The real path was checked by hand (the throwaway Worker, the live server).
- Hyperdrive's metrics page in the dashboard is the way to see the query count; I did not automate that check.
- The `step-06` branch still holds the step 5 company's rows (it was copied from `step-05`). Row-level security hides them from the new company.

## Reflection
I learned how to use row-level security (RLS) in PostgreSQL to protect each company's data. I also learned why the server should use a database role that cannot bypass this security.
 When I first tried to connect with Claude, I got a "couldn't register" error. I checked the live URL and deployment list and found that the Worker was empty because I ran the secret command before deploying. I ran `npm run deploy` again, and it worked.

 I want to understand more about how PostgreSQL applies different security policies to different roles. I will test some queries using `EXPLAIN` with the `stockroom_app` role to understand how it works.