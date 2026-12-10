# Architecture: the boundaries every change must stay inside

Coding agents write most of this server, and nobody reads every line. So instead of reading every line, I control its **shape**: a few modules each do one risky job, and nothing else is allowed to do that job. `scripts/check-architecture.sh` (`npm run check:architecture`, run in CI on every push) fails any change that crosses a rule below.

**How rules change.** A rule and the code it governs never change in the same commit. If a rule is wrong, change this file and the check in their own commit first, with the reason, and only then the code.

## The modules that hold the risky jobs

| Job | The only place it happens | Why |
| --- | --- | --- |
| Talk to Postgres (the `pg` driver, `BEGIN`, `COMMIT`) | `src/db.ts` | One place opens and closes connections and transactions, so a connection is never left open. |
| Open a transaction and set its company (`set_config('app.tenant_id', ...)`) | `src/tenant.ts` (`forTenant`) | Row-level security trusts `app.tenant_id`. If any other code set it, it could set the wrong company. |
| Choose a company's database (shared or dedicated) | `src/tenant-router.ts` (`databaseFor(tenant).run(...)`), with the list in `src/tenant-databases.ts` | Tools never know which database they use, so moving a company to its own database changes no tool. |
| Name per-company storage (KV keys, Durable Object names) | `tenantKey` and `tenantObjectName` in `src/tenant.ts` | Every name starts with `org:<orgId>`, from the token, so two companies can never share an entry. |
| Read and write Workers KV | `src/company.ts` (the settings cache) | One file, one key shape (`settingsKey`, built with `tenantKey`). |
| Read a secret | `src/index.ts` (`BETTER_AUTH_SECRET`), `src/server.ts` (`CONFIRM_KEY`) | A secret read in one place cannot leak from twenty. |
| Decide who may call a tool, count calls, write the audit line | `src/guard.ts` | Every tool and extension method passes through it (step 16). |

## The rules the check enforces

| Rule | What the check searches for | Allowed only in |
| --- | --- | --- |
| 1. Only the database module imports the Postgres driver | `from "pg"`, `@neondatabase/...`, `postgres` | `src/db.ts` |
| 2a. Only the tenant module opens a transaction | `.transaction(`, a `BEGIN` / `COMMIT` / `ROLLBACK` string | `src/tenant.ts`, `src/db.ts` |
| 2b. Only the tenant module sets the company | `app.tenant_id` | `src/tenant.ts` |
| 3. Only the tenant router opens a database or calls `forTenant` | `openDatabase(`, `forTenant(` | `src/tenant-router.ts` (and where they are defined) |
| 3b. Only the router and its list name the Hyperdrive bindings | `HYPERDRIVE` | `src/tenant-router.ts`, `src/tenant-databases.ts`, `src/db.ts` (a comment) |
| 4a. Durable Object names come only from `tenantObjectName` | every `getByName(`, `idFromName(`, `newUniqueId(` line must contain `(tenantObjectName(` | anywhere, with the helper |
| 4b. Only one file touches Workers KV | `KVNamespace`, `env.CACHE.get/put/...` | `src/company.ts` |
| 5. Each secret is read in one place | `env.BETTER_AUTH_SECRET`, `env.CONFIRM_KEY` | `src/index.ts`, `src/server.ts` |
| 6. No input schema has a company or user id | `orgId`, `userId`, `org_id`, `companyId`, `tenantId` and the like followed by `: z.` | `src/event-queue.ts`, `src/imports.ts` (queue message envelopes, written by the server, never by a person) |
| 7. Widgets borrow only types from the server | every `from "../src/..."` line in `widgets/` must be `import type` | |
| 7b. Widgets never use Worker-only modules | `from "cloudflare:..."` in `widgets/` | |

The check reads `src/` and `widgets/`. It fails, and never passes, if either folder is missing or a search itself fails.

## What the check cannot catch

A text search cannot understand the code, so these stay with the review and the tests:

- **The same thing written another way**: a dynamic `import()`, a re-export from another file, a string built in pieces, or a driver other than `pg`. Review any new dependency in `package.json` by hand.
- **Meaning**: a tool passing the wrong company to a helper, or a key built from tool input before it reaches the helper. The cross-tenant suite (`test/tenancy/`) and the data matrix test catch these, and CI runs them on every push.
- **`scripts/` and `test/`**: migration and seed scripts use the owner's connection string on purpose, and tests reach into the database to check it. They are outside the rules.

## Proof that the check works

On 10 December 2026 I added `import { Client } from "pg";` to `src/draft-tools.ts` (not committed), and the check printed:

```text
BROKEN: 1. Only src/db.ts imports the Postgres driver (pg)
  src/draft-tools.ts:1:import { Client } from "pg";

Architecture check FAILED. Move the code behind the module the rule names, or, if the rule is wrong, change ARCHITECTURE.md and this script in their own commit first.
```

It also failed for a Durable Object named from `tenant.userId` instead of `tenantObjectName` (rule 4a), for a widget importing code from `src/` (rule 7), and with "the folder widgets/ is missing" when the folder was renamed. Each edit was then undone.
