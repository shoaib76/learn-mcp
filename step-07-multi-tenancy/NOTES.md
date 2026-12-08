# Step 07 notes

**Live server:** https://learn-mcp-step-07.shoaib76.workers.dev/mcp

The step 6 sales server, made multi-tenant: one deployment serves many companies, each company's data stays apart, and one "enterprise" company has its own database. The full decision record and test results are in [TENANCY.md](TENANCY.md).

## What I built

- **A tenant module** (`src/tenant.ts`). Once per request it turns the verified token into one tenant context: `{ orgId, userId, role, tier, database, requestId }`. The company comes only from the token. The role and tier are read from D1 on every request, so a removal or demotion counts on the next call.
- **A tenant router** (`src/tenant-router.ts`). Shared companies go to the shared database (`neondb`, binding `HYPERDRIVE`). The enterprise company goes to its own database (`stockroom_enterprise`, binding `HYPERDRIVE_ENTERPRISE`). The tools only call `databaseFor(tenant).run(...)` and never know which one they use.
- **A tenant directory**: the `tenants` table in D1 (`migrations/0002_tenants.sql`). No row means "shared".
- **Company settings**: a new table `company_settings` (Neon migration `0008`, row-level security forced), cached in Workers KV under `org:<orgId>:settings`.
- **Five new tools**: `list_my_companies`, `get_company_settings`, `update_company_settings` (admin), `invite_member` (admin) and `remove_member` (admin), plus a page, `/accept-invitation`, where an invited person signs in and accepts.
- **Helpers for later steps**: `tenantKey()` (KV keys), `tenantObjectName()` (Durable Objects), `TenantEnvelope` and `recheckEnvelope()` (queues, Workflows, tasks, events).
- **A cross-tenant test suite** in `test/tenancy/`.

## Words to know

- **Tenant**: one customer company.
- **Shared tier**: the company's rows sit in shared tables with other companies' rows, kept apart by row-level security.
- **Dedicated tier**: the company has its own database.
- **Tenant context**: who is calling, for which company, with which role and tier. Worked out once per request.
- **Tenant router**: the one place that picks the database for a company.
- **Tenant-scoped key**: a name that starts with the company, like `org:<orgId>:settings`.

## Resources made for this step

| What | Name |
| --- | --- |
| Worker | `learn-mcp-step-07` |
| D1 (sign-in data and the tenant directory) | `learn-mcp-step-07-auth` |
| KV (settings cache) | binding `CACHE` (id `ef28…6c`) |
| Neon branches | `step-07` (from `step-06`, used by the deployed server) and `step-07-dev` (from `step-07`, for `npm run dev`) |
| Databases on each branch | `neondb` (shared) and `stockroom_enterprise` (dedicated) |
| Hyperdrive (caching off) | `learn-mcp-step-07` (shared) and `learn-mcp-step-07-enterprise` |

## Commands for this step

| Command | What it does |
| --- | --- |
| `npm test` | Runs all 196 tests (no real database: two in-memory Postgres databases) |
| `npm run typecheck` | Checks the TypeScript |
| `npm run db:migrate` / `db:migrate:remote` | Migrates EVERY tenant database on the branch, and creates `stockroom_enterprise` if it is missing |
| `npm run db:check` / `db:check:remote` | The role check, on every tenant database |
| `npm run db:app-role` / `db:app-role:remote` | New password for `stockroom_app` (one role for both databases on a branch) |
| `npm run hyperdrive:create` | Makes both Hyperdrive configs, caching off |
| `npm run tenant:dedicated:remote -- <admin email>` | Puts that admin's company on the dedicated tier (before it has data) |
| `npm run db:seed -- <email> --remote` | Copies the sample sales into the company's own database |
| `npm run db:sql -- scripts/where-is-the-data.sql --remote [--enterprise]` | Shows which companies have orders in each database |
| `npx wrangler deploy --secrets-file .dev.vars.production` | First deploy of a new Worker together with its secret (newer Wrangler refuses a first deploy without it) |

## Test results

**Automated:** `npm test` passes **196 tests in 8 files** (148 from step 6, 48 new in `test/tenancy/`). The router was broken on purpose once (every company sent to the shared database): 4 tenancy tests failed, then passed again once it was fixed.

**Live, on the deployed server:**

| Who | Where | What happened |
| --- | --- | --- |
| John (admin, shared tier) | Claude | Sees 244 orders of his own company. |
| Shoaib (admin, dedicated tier) | ChatGPT | Sees 244 orders of his own company, from `stockroom_enterprise`. Settings show his own USD. |
| Shoaib | ChatGPT | `invite_member` gave an accept link (no email is sent). |
| John | Browser | Signed in on `/accept-invitation` and accepted. The invitation is "accepted" in D1. |
| John | Claude | Reconnected: the company page asked which company, he picked Shoaib's. No loop on the deployed server. `list_my_companies` showed both, with Shoaib's as current, John as member. |
| John (member in Shoaib's company) | Claude | "Change the currency to EUR" was refused: only admins can. |
| Shoaib | ChatGPT | `remove_member` removed John (asked for a confirmation first). |
| John | Claude | His next request was refused: he is no longer a member. |
| Shoaib | ChatGPT | "Show order SO-0245" was refused: "No order SO-0245 was found in your company." |

**Which database each company reached** (`npm run db:sql -- scripts/where-is-the-data.sql --remote` and `--enterprise`): John's company has 244 orders in `neondb` and none in `stockroom_enterprise`. Shoaib's company has 244 orders in `stockroom_enterprise` and none in `neondb`. Each `/mcp` call also logs a `tenant_database` line with the company and the binding it used (Cloudflare dashboard, Workers, `learn-mcp-step-07`, Logs).

Screenshots: `claude.png` (John) and `chatgpt.png` (Shoaib).

## End-of-step review

What I checked: the step's submission checklist, the tests, the live server and its databases, and my screenshots.

- ✅ No tool takes a company or user id (tested on `tools/list`).
- ✅ The cross-tenant suite passes for a shared and a dedicated company.
- ✅ The role check passes on all four databases (two branches, two databases each).
- ✅ Both Hyperdrive configs have caching off and log in as `stockroom_app`.
- ✅ No secrets in git: `.dev.vars` and `.dev.vars.production` are ignored, and the one-time secrets file was deleted after the deploy.

Still open, on purpose:
- **The live "another company's order" test was weaker than planned.** John never confirmed his new order in Claude, so SO-0245 did not exist anywhere when Shoaib asked for it. The real case (an order that exists in the other company) is covered by the automated test "A guessing B's order number finds nothing".
- **The browser remembers the last sign-in.** To connect a second person in ChatGPT, I had to delete the site's cookies first, or the server signed me in as John again. A "Use another account" button on the consent page would fix this.
- **Invitations cannot prove who owns an email,** because the server sends no email (see TENANCY.md). A real product would verify emails first.
- **Per-company single sign-on** (the optional prompt 6) was not built.
- The shared database on `step-07` still holds rows of two step 6 companies (copied with the branch). They do not exist in step 7's sign-in database, so nobody can reach them.
- Updated pins: `wrangler` 4.171.0 and `@cloudflare/vitest-plugin` 1.10.3, because the old test runtime refused today's `compatibility_date`.

## Reflection

<!-- Write these three lines yourself, in your own words. -->
What I learned: ...
What was hard, and how I got past it: ...
What I will learn next on my own: ...
