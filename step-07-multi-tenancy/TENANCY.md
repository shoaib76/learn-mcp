# TENANCY.md: how this server keeps companies apart

Stockroom sells to many small distributors on a shared plan, and to one large retailer that wants its own database. One deployment (`learn-mcp-step-07`) serves them all. This file records how the data is kept apart, why, and how we proved it.

A *tenant* is one customer company. In the code it is a Better Auth *organization*, and its id is `orgId`.

## 1. Three ways to keep tenants' data apart

| | **Shared tables + row-level security** ("pool") | **A schema per company** ("bridge") | **A database (or Neon project) per company** ("silo") |
| --- | --- | --- | --- |
| How it works | One set of tables. Every row has `org_id`. Postgres hides other companies' rows (RLS). | One Postgres schema per company, same tables in each. The server picks the schema. | Each company has its own database, or even its own Neon project. |
| Isolation | Good, if RLS is forced and the role cannot skip it. One bug in a policy could expose rows. | Better: tables are separate, but the same role can still read every schema unless rights are set per schema. | Strongest: nothing is shared but the server code. |
| Cost | Lowest: one database for everyone. | Low: one database, but many tables. | Highest: one database (or project) and one Hyperdrive config per company. |
| Migrations | Run once. | Run once per schema. Thousands of schemas make this slow. | Run once per database. Needs a script that loops over every tenant database. |
| Noisy neighbours | One busy company can slow everyone (same compute). | Same compute, same problem. | A separate Neon project has its own compute, so no. A separate database on the same branch still shares compute. |
| Backups and restore | One backup. Restoring ONE company means picking its rows out. | Can dump one schema. | Restore one company on its own. Easy. |
| Compliance | Data sits next to other companies' data. Some enterprises refuse this. | Same database, so often the same answer. | Can be put in a chosen region, deleted completely, audited alone. |
| When to use | Many small customers. | Rarely worth it on Neon. | Customers who pay for it or must comply. |

## 2. Our decision

- **Shared tier (the default):** shared tables with row-level security, in the shared database (`neondb`). Every small company is here. This is what steps 5 and 6 built.
- **Dedicated tier (enterprise):** the company gets its own database, `stockroom_enterprise`, reached through its own Hyperdrive config (binding `HYPERDRIVE_ENTERPRISE`). The SAME migrations run on it, so the same tools work. Row-level security is on there too, as a second guard.
- We do **not** use a schema per company: it gives little more isolation than RLS, and costs many migrations.

In this bootcamp the dedicated database lives on the same Neon branch as the shared one, because the free plan is enough for that. For a real enterprise customer we would give it its **own Neon project** (own compute, own region, own backups). Only the Hyperdrive config would change; the code would not.

**Where the tier is written down.** The `tenants` table in D1 (`migrations/0002_tenants.sql`): `org_id`, `tier` and `database_binding`. A company with no row is shared. It sits in D1, next to the companies and memberships, because the server must know where a company's data is *before* it can open that database. It holds a binding name (never a connection string), and the Worker accepts only names on its own list (`src/tenant-databases.ts`). If a dedicated company names an unknown database, the request is refused: it never falls back to the shared database.

## 3. One tenant context per request

`src/tenant.ts` has the tenant module. Once per request, `index.ts` calls `resolveTenant()`, which builds:

```
{ orgId, userId, role, tier, database, requestId, email, name }
```

- `userId` comes from the verified token (`sub`).
- `orgId` comes from the verified token (`org_id`), chosen on the sign-in page when the user connected. A token speaks for one company for its whole life. **No tool takes a company or user id as input.** To work in another company, the user disconnects and connects again.
- `role` is read from D1 on **every request**, in the same query as the membership. So a removed member is shut out, and a demoted admin loses admin tools, on their very next call, even though their token is still valid.
- `tier` and `database` come from the `tenants` table, in the same query.
- `requestId` is new for each request, for logs and (from step 12) background work.

Membership decides which company's data a call may touch. The role decides what the call may do there.

## 4. Every place the server touches company data

| Place | What it holds | How it gets the company |
| --- | --- | --- |
| Sales tools (`describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_order`, `get_sales_summary`, `create_order`) | Neon rows | `databaseFor(tenant).run()` in `src/tenant-router.ts`: picks the shared or dedicated database, then `forTenant` sets `app.tenant_id` for one transaction. Every query also has `WHERE org_id = $1`. |
| `get_company_settings`, `update_company_settings` | `company_settings` table (migration 0008) | Same router. The KV copy is under `tenantKey(tenant, "settings")` = `org:<orgId>:settings`. |
| `list_company_members`, `list_my_companies` | D1 `member`, `user`, `organization` | `tenant.orgId` and `tenant.userId` from the context. Company ids are never sent to the model. |
| `invite_member`, `remove_member` | D1 `invitation`, `member` | Better Auth's own database adapter, with `tenant.orgId`. The tools check the admin role themselves. |
| Resources and prompts | None: since step 5 this server has tools only. | Tested: `resources/list` and `prompts/list` answer "Method not found". |
| Workers KV (`CACHE`) | Settings copies only | Keys built only by `tenantKey()`, so every key starts with `org:<orgId>:`. A test checks no other key exists. |
| Logs | Ids only, never rows or SQL | `tenant_database` and `database_error` lines carry `requestId`, `orgId`, the tier and the database binding. |
| Later steps | Durable Objects, queue messages, Workflow runs, tasks, events | Helpers are ready: `tenantObjectName(ctx)` (`org:<orgId>:user:<userId>`), `tenantEnvelope(ctx)` and `recheckEnvelope()` (re-checks membership and role when the work runs). |

## 5. A company's life

- **Create:** a new account gets its own company, with the person as admin (from step 4).
- **Invite:** an admin calls `invite_member`. The server sends **no email**, so the tool returns a link (`/accept-invitation?id=...`, valid 48 hours). The person opens it, signs in or signs up, and accepts. Better Auth accepts only if the signed-in account's email is the invited email.
- **Work in another company:** `list_my_companies` shows them all. To switch, disconnect and connect again, then pick the company on the sign-in page.
- **Remove:** an admin calls `remove_member`. The person loses access on their next request. Any invitation still waiting for them is cancelled. An admin cannot remove themselves.
- **Move to the dedicated tier:** `npm run tenant:dedicated -- <admin email>` (only for a company with no data yet). Moving a company that already has data is a planned job: copy its rows to the new database, check the counts, switch the `tenants` row, then delete the old rows.
- **Close:** not a tool on purpose (it cannot be undone). The operator deletes the organization in D1 (members, invitations and the `tenants` row go with it) and the company's rows in its database (or drops the dedicated database).

### A limit we accept, written down

Because this server sends no email, **no email address is ever verified**. Accepting an invitation checks that the signed-in account has the invited email, but anyone could have signed up with that email first. So someone who guesses whom you will invite, and registers that address before them, could accept the link. We reduce the risk: links are long random ids, last 48 hours, are cancelled when the person is removed, and an admin sees every member with `list_company_members`. A production server would send a verification email (Better Auth `emailVerification`) and turn on `requireEmailVerificationOnInvitation`.

### Other things to know

- **The settings cache can be up to a minute old** in other Cloudflare locations after a change (Workers KV is eventually consistent). That is fine for settings. Roles and membership are never cached: they come from D1 on every request.
- **Hyperdrive query caching is off** for both configs, because the cache does not see `app.tenant_id` and could hand one company's answer to another.
- **Per-company single sign-on** (the optional prompt 6) is not built in this step.
- **Noisy neighbours:** on the shared tier, one busy company shares compute with the rest. Per-company limits come in step 11 (Durable Objects) and step 20 (plans).

## 6. Proof: the cross-tenant suite

`test/tenancy/` acts as one company and tries to reach the other. Company A ("Alice") is shared; company B ("Bob") is dedicated. Every attempt must fail.

| Attempt | Result |
| --- | --- |
| B's new order is written to B's database, not the shared one; A's rows are only in the shared one | Pass |
| A asks for B's newest order by its number (`get_order`) | Refused: "not found" |
| A searches for B's customer by name and email, and tries to order for it | Nothing found; order refused |
| A query with its `WHERE` clause removed, as `stockroom_app`, with A set: on the shared database | Only A's rows |
| The same on B's dedicated database | No rows at all |
| No company set, on either database | No rows |
| A changes its settings; B reads its own | B still has the defaults; each KV entry is under its own `org:<orgId>:settings` key, and no key lacks a company |
| A company id slipped into tool arguments (`org_id`, `orgId`) | Ignored; A still sees only A |
| Any tool input named like a company, user or tenant | None exists (checked on `tools/list`) |
| Resources and prompts read by URI or name | None exist ("Method not found") |
| Alice makes B her active company, through Better Auth and through the company page | Refused, so no token for B can be made |
| A user in two companies connects to each in turn | Each token sees only its own company |
| A demoted admin calls an admin tool | Refused on the very next call (403 message) |
| A member calls every admin tool | All refused with "403 Forbidden"; nothing changed |
| A removed member's unexpired token | HTTP 403 on the next call |
| A dedicated company with an unknown database | Refused; never sent to the shared database |
| Someone signed in with a different email accepts an invitation | HTTP 403 |
| The helpers: `tenantKey` (cannot be tricked by `:`), `tenantObjectName`, `tenantEnvelope` and `recheckEnvelope` after removal and demotion | Pass |

To check that the suite really catches mistakes, we broke the router on purpose (every company sent to the shared database): four tests failed, then passed again once it was put back.

**Total: `npm test` runs 196 tests in 8 files, all passing** (148 carried over from step 6, plus 48 new in `test/tenancy/`).
