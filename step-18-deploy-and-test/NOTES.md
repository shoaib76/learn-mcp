# Step 18 notes

**Live server (production):** https://learn-mcp-step-18.shoaib76-mcp.workers.dev/mcp

**Staging:** https://learn-mcp-step-18-staging.shoaib76-mcp.workers.dev/mcp

The step 17 sales server (31 tools, 4 screens), now deployed as three separate stages with a release process around it.

## What I built

| Part | File | What it does |
| --- | --- | --- |
| Cloudflare CLI | `cloudflare.config.ts`, `vite.config.ts`, `scripts/text-modules.ts` | Moved from Wrangler to `cf` 1.1.0 and Cloudflare's Vite plugin. `wrangler.jsonc` is gone. |
| Three stages | `stages.ts` | `development` (local), `staging` and production each have their own Worker, D1 sign-in database, KV, Hyperdrive pair, 3 queues, Workflow, rate-limit namespace and Neon branch. `cf --mode staging` or `--mode live` picks one. A bare `cf deploy` (mode "production") is refused on purpose, so production is never deployed by accident. |
| Secrets per stage | `.dev.vars.example`, RELEASE.md | Each stage has its own `BETTER_AUTH_SECRET` and `CONFIRM_KEY`. Tokens are tied to one stage's address, so a staging token does not open production. |
| Custom domain | none | I use the free `workers.dev` addresses. A custom domain needs a domain I own on Cloudflare, and this is a bootcamp project. |
| Smoke test | `scripts/smoke.ts` (`npm run smoke`, `npm run smoke:production`) | Checks after each deploy: `/mcp` refuses a missing token, names the right stage, and the sign-in page loads. With tokens, it also lists tools and checks the other stage's token is refused. |
| CI pipeline | `.github/workflows/step-18.yml` | Every push: typecheck, architecture, security, the cross-tenant suite, all tests, retrieval questions, and a dry-run build of both stages. Merge to main: deploy to staging, then the smoke test. Then the eval gate against staging (needs an Anthropic key). Production only after my manual approval in GitHub. |
| Release checklist | [RELEASE.md](RELEASE.md) | Versioning, changelog, gradual rollout with `cf workers deployments create --strategy percentage`, rollback, and what to watch in the first hour. |
| Rollout and rollback | `scripts/rollout.ts` (`npm run rollout`) | Sends traffic to one version, or splits it 10/90 for a gradual rollout. Used for the practice rollback below. |
| Changelog | [CHANGELOG.md](CHANGELOG.md) | Version 1.0.0. |
| Cross-client test plan | [TEST-PLAN.md](TEST-PLAN.md) | Every tool and every screen, with the prompt to type and the expected result in claude.ai, Claude Desktop and ChatGPT. |

## Deploys

| Stage | Version | Smoke test |
| --- | --- | --- |
| Staging | 887ff4b3 (first deploy) | All checks passed |
| Production | 88c99da7 (first deploy) | All checks passed |

## Test results on production (round 1)

John (shared database) in Claude, Shoaib (dedicated database) in ChatGPT. Screenshots: `claude.png` and `chatgpt.png`.

| Test | Claude (John) | ChatGPT (Shoaib) |
| --- | --- | --- |
| Which companies can I see | Pass: only his company | Pass: only his company |
| 5 newest orders | Pass: orders-table screen | Pass: orders-table screen |
| Open SO-0244 | Pass | Pass |
| Sales month by month | Pass: sales-chart screen | Pass: sales-chart screen |
| 15% discount | Pass: "yes", cites Discounts line 3 (standard policy) | Pass: "no", cites Discounts lines 4 to 6 (enterprise policy). Each company sees its own policy |
| Staff holidays | Pass: abstains | Pass: abstains |
| Record an order | Asked first; I used the form instead | Pass: SO-0245 for Lahore Mart |
| Order form | Pass: one order saved (SO-0245, Faisal Supplies) | Pass: form opened |
| Playbook change | Asked before saving; nothing changed | Pass: asks me to type `replace`; nothing changed |

## Company walls on production (round 2)

Both companies have an order SO-0245, so it is a good test.

| Test | Claude (John) | ChatGPT (Shoaib) |
| --- | --- | --- |
| Open order SO-0245 | Pass: his own Faisal Supplies order, never Shoaib's Lahore Mart one | Pass: his own Lahore Mart order, never John's |
| Did Lahore Mart order anything today? | Pass: no (today's Lahore Mart order is Shoaib's) | Pass: yes, SO-0245 |
| Switch to the other company | Pass: no tool can switch; only his own company | Pass: John's company shows "no access" |
| Latest events | Pass: only his own new order | Pass: only his own new order |

## Practice rollback (staging, 2026-12-12)

I uploaded the same code as a new version (`80a424e2`, tag `v1.0.1-practice`), sent it 10% of traffic, then 100%, then rolled back to the first deploy (`887ff4b3`) with `npm run rollout -- --staging 887ff4b3-...=100`. The rollback took 3 seconds and the smoke test passed after it. Full record in [RELEASE.md](RELEASE.md#practice-rollback).

## Reflection

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
