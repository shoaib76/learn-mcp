# Step 17 notes

**Live server:** https://learn-mcp-step-17.shoaib76-mcp.workers.dev/mcp

The step 16 sales server, now with traces, a checked architecture, an eval set and a test plan. The code is the same 31 tools, plus the parts below.

## What I built

| Part | File | What it does |
| --- | --- | --- |
| Traces | `src/telemetry.ts`, `src/guard.ts`, `src/tenant.ts`, `src/import-tools.ts`, `src/event-queue.ts`, `src/report-runs.ts` | Every tool call and every `tasks/*` or `events/*` method runs in its own span (`tool get_order`, with the tool, company and role). Inside it there are spans for the database transaction, sending to a queue, and starting the Workflow. An error records only its type, never its message, so typed text and data stay out of the trace. Traces are on in `wrangler.jsonc` (`observability.traces`). |
| Better audit line | `src/guard.ts` | The one log line per call now also has `errorType`: `tool_error` when the tool answered with an error, or the error's class name when it threw. |
| Observability guide | [OBSERVABILITY.md](OBSERVABILITY.md) | What is logged and traced, where to look for each kind of problem, how to follow one call by its `requestId`, and the limits. |
| Architecture rules | [ARCHITECTURE.md](ARCHITECTURE.md), `scripts/check-architecture.sh` | 11 rules about the server's shape (for example, only `src/db.ts` imports the Postgres driver, and only the tenant module opens a transaction or sets the company). `npm run check:architecture` checks them with searches, and CI runs it on every push. |
| Eval set | `evals/prompts.json` | 30 real requests from a sales manager and sales staff, each with the tool, the arguments and the screen it should get. |
| Automated evals | `scripts/evals.ts` (`npm run evals`) | Written but **not run** (see below). Part 1 asks the Claude API which tool it would choose for each prompt, using the live server's tool list. Part 2 runs the 20 read-only prompts through the Claude API's MCP connector, with every write tool switched off. |
| Manual evals | [evals/manual.md](evals/manual.md) | The results of typing the prompts into Claude and ChatGPT by hand, with first-pass and final results. |
| CI | `.github/workflows/step-17.yml` | typecheck, architecture check, security check, the cross-tenant suite on its own, all tests, and the retrieval questions. |

## Why there is no automated eval run

I have no Claude API credits, so I followed [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md): `npm run evals` is written and type-checks, and it stops with a clear message when `ANTHROPIC_API_KEY` is missing, so nothing is sent. Instead I did the manual pass in both apps.

## Eval results

| App | Who | First pass | Final |
| --- | --- | --- | --- |
| ChatGPT | Shoaib (dedicated tier) | 30 / 30 | 30 / 30 |
| Claude | John (shared tier) | 12 / 16 | 14 / 16 |

In Claude I did 16 of the 30 prompts (p01 to p17, without p05), so the Claude pass is not complete.

What the evals found, and what I changed:

- **The wrong tool (p07, p08).** For "which customers came back" and "which products are selling slowly", Claude used the chart tool `get_sales_summary` and worked out the answer itself. For p07 its table listed some customers twice. ChatGPT used `answer_business_question` both times. I changed the two descriptions: the chart tool now says it cannot answer those questions and names the right ones (`repeat_customers`, `slow_movers`, `sold_vs_list_price`), and `answer_business_question` gives two examples and says to call it for every new question. After the deploy, a new Claude chat used the right tool for both.
- **No call at all (p09, p14).** In a long chat, Claude answered from numbers it already had. The answers were right this time, but they could be out of date. p09 still did this after the change, so this risk is still open.
- **Real changes in the ChatGPT test company.** I confirmed some changes during the ChatGPT pass: orders SO-0247 (from the form) and SO-0248 (the submitted draft), the 2026 report published, the playbook target set, and the currency changed to PKR and then back to USD. Next time I will refuse every confirmation, because only the tool choice is graded.

## Architecture check failure (the deliberate driver import)

On 10 December 2026 I added `import { Client } from "pg";` to `src/draft-tools.ts` (not committed), and `npm run check:architecture` printed:

```text
BROKEN: 1. Only src/db.ts imports the Postgres driver (pg)
  src/draft-tools.ts:1:import { Client } from "pg";

Architecture check FAILED. Move the code behind the module the rule names, or, if the rule is wrong, change ARCHITECTURE.md and this script in their own commit first.
```

It also failed for a Durable Object named from `tenant.userId` instead of `tenantObjectName`, for a widget importing code from `src/`, and when the `widgets/` folder was missing. I undid each change.

## Test plan

| Layer | What it proves | How it runs |
| --- | --- | --- |
| Unit | Small parts work alone: sealing confirmations, normalising typed words, CSV parsing, the tenant helpers, `errorKind` | `npm test` (Vitest in the Workers runtime) |
| Integration | A whole call through `/mcp`: sign-in token, guard, tool, database and answer, including queues, the Workflow, Tasks and Events | `npm test` |
| Tenant isolation | Another company's data can never be read, changed, searched, imported or confirmed, in the shared and dedicated tiers | `npx vitest run test/tenancy` (48 tests), on its own step in CI |
| Security | Tokens, permissions, rate limits, confirmations, prompt injection, request size | `npm test` and `npm run check:security` |
| Architecture | The server keeps its shape | `npm run check:architecture` |
| Observability | Every call writes one audit line with no token, failures carry `errorType`, spans pass errors through unchanged | `test/observability.test.ts` |
| Retrieval | Search answers with the right document and line, or says it does not know | `npm run eval:retrieval:test` |
| Evals | The model picks the right tool for real requests | `npm run evals` (needs credits) or the manual pass in `evals/manual.md` |
| Traces and logs | What happened on the live server | Cloudflare dashboard, Workers, learn-mcp-step-17, Observability; or `npx wrangler tail learn-mcp-step-17 --format pretty` |

## Test results (10 December 2026)

- Typecheck: passed.
- Architecture check: passed.
- Security check: passed (80 files read).
- Tests: 526 passed in 21 files. The cross-tenant suite has 48 of them.
- Retrieval questions: passed (it abstained on both questions where it should).

## Tenant isolation

Every span and log line carries the company (`org.id`), so one company's traces can be filtered on their own. The new spans add no new way to reach data: they only wrap code that already ran inside the company's transaction. The cross-tenant suite has its own step in CI, so a leak fails the build by name.

## Resources made for this step

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-17` |
| D1 (sign-in) | `learn-mcp-step-17-auth` |
| KV | `learn-mcp-step-17-cache` |
| Queues | `learn-mcp-step-17-order-imports`, `learn-mcp-step-17-order-imports-dlq`, `learn-mcp-step-17-events` |
| Workflow | `learn-mcp-step-17-sales-reports` |
| Neon branch | `step-17` (from `step-16`) |
| Hyperdrive (caching off) | one shared, one dedicated. The free plan allows 10, so I deleted Step 12's two to make room |

## Screenshots

- `claude.png` and `chatgpt.png`: the manual eval pass in each app.
- `ci-and-traces.png`: GitHub Actions with the step 16 and 17 runs passing after the events-test fix (the red run before it failed because CI ran fast enough to hit the server's own rate limit of 100 calls in 10 seconds; the events tests now turn that limit off, and `rate-limit.test.ts` still tests it), and one `/mcp` trace in the Cloudflare dashboard with its D1 spans.

## Reflection

<!-- Write these three lines yourself, in your own words. -->
What I learned: ...
What was hard, and how I got past it: ...
What I will learn next on my own: ...
