# Changelog

Every release of the Stockroom sales server is listed here, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the version numbers follow [Semantic Versioning](https://semver.org/). `RELEASE.md` (section 4) says what counts as a major, minor or patch change for this MCP server.

## 3.0.0 (step 20): plans, usage limits and Stripe

### Added
- Three plans (Free, Team, Business) with monthly call limits, counted per company in a `CompanyUsage` Durable Object and checked by the guard before every tool call. See BILLING.md.
- `get_my_plan` and its screen (`ui://stockroom/plan.v3.html`): the plan, this month's use and the plans there are. No checkout inside.
- `upgrade_plan` (owners and admins): a Stripe Checkout in TEST mode, opened with a URL-mode elicitation, or a plain link for apps without it. The plan changes only when Stripe's signed webhook (`POST /stripe/webhook`) confirms.
- A `/billing` return page, and `npm run stripe:setup` and `npm run stripe:webhook`.
- Migration 0016: `plans`, `company_billing`, `checkout_sessions`, `stripe_events`, and two narrow lookups for the webhook.
- DISTRIBUTION.md: what the Claude and ChatGPT directories need.

### Changed
- Breaking: a company on the Free plan can no longer start sales reports or bulk imports, and every plan has a monthly limit.
- A sales report counts 50 calls per month it covers, and asks first when that is 10% or more of the plan.
- Queued imports and running reports stop at their next step if the company's plan no longer includes them.
- Every screen address moved from `.v2` to `.v3`. Refresh the connector in each app.

## 2.0.0 (step 19): the intent-driven dashboard

### Added
- `show_dashboard`: the model picks up to 4 panels (kpis, chart, table, forecast, my_work, targets) for the user's request, filled with the caller's company data. See DASHBOARD.md.
- A dashboard screen (`ui://stockroom/dashboard.v2.html`) and a shared widget library (`widgets/shared/parts.tsx`): KPI cards, bar chart, table, info list.
- `evals/dashboard.json` (20 prompts), `npm run evals:dashboard`, and `evals/dashboard-manual.md`.

### Changed
- Every screen address moved from `.v1` to `.v2`, because the sales chart now uses the shared parts. Refresh the connector in each app.
- The `monthly-sales-review` skill (2.0.0) builds the review with one dashboard and one chart.
- Step 19 has no staging stage: the free plan's Hyperdrive and D1 limits are full (see stages.ts).

## [Unreleased]

Nothing yet.

## [1.0.0] (step 18) - 2026-12-10

The first release to staging and production. The tools, their inputs and outputs, the resources and the skills are the same as in step 17.

### Added

- Three stages in `stages.ts`: development (your computer, Neon `step-18-dev`), staging (Worker `learn-mcp-step-18-staging`, Neon `step-18-staging`) and production (Worker `learn-mcp-step-18`, Neon `step-18`). Each has its own D1, KV namespace, queues, Workflow, Hyperdrive configs, rate limit namespace and secrets, so nothing is shared.
- A smoke test (`npm run smoke` for staging, `npm run smoke:production`) that checks the sign-in door, the protected resource address and, with a test token, one read call.
- An eval gate: `npm run evals` runs against staging by default and fails below a 90% pass rate. Without a Claude API key, the manual pass in `evals/manual.md` is the gate.
- A CI pipeline (`.github/workflows/step-18.yml`): checks on every push; on `main`, deploy to staging, smoke test, eval gate, then production after a person approves it in GitHub.
- Scripts that take `--staging` or `--production` (`--remote` still works as the old name for production), and new npm scripts for each stage: `deploy:staging`, `deploy:production`, `db:migrate:<stage>`, `db:app-role:<stage>`, `db:check:<stage>`, `auth:migrate:<stage>` and `hyperdrive:create:<stage>`.
- `RELEASE.md`: the release checklist, gradual rollout, rollback and what to watch after a release. And this changelog.

### Changed

- Moved from Wrangler to the Cloudflare CLI (`cf` 1.1.0). The Worker is configured in a typed `cloudflare.config.ts` instead of `wrangler.jsonc`, and built with Cloudflare's Vite plugin (`vite.config.ts`). Wrangler is no longer installed.
- The Durable Objects (`UserState` and `CompanyEvents`) are reached through `exports` from `cloudflare:workers`, so they need no bindings. The Workflow keeps its `SALES_REPORTS` binding.
- `.md` and `.html` files are imported as text by a small Vite plugin (`scripts/text-modules.ts`), in place of Wrangler's rules.
- The server reports version 1.0.0.
- A deploy goes to staging unless you ask for production (`npm run deploy` is `deploy:staging`).
