# Step 20 notes: plans, usage limits and Stripe

**Live server:** https://learn-mcp-step-20.shoaib76-mcp.workers.dev/mcp

## What I built

- **Three plans** in Neon (`plans` table, migration 0016):

  | Plan | Price | Calls a month | Reports and imports |
  | --- | --- | --- | --- |
  | Free | $0 | 300 | No |
  | Team | $19 | 5,000 | Yes |
  | Business | $79 | 25,000 | Yes |

  Why these numbers is in [BILLING.md](BILLING.md).
- **Usage counted per company** in a Durable Object named `org:<orgId>:company` (`src/usage.ts`).
  - The guard checks it before every tool call.
  - `get_my_plan`, `upgrade_plan` and `list_my_companies` are free, so a company at its limit can still see its plan and upgrade.
  - A report costs 50 calls per month it covers. It asks first (a form, or a typed word) when that is 10% or more of the plan.
  - At the limit, an owner or admin gets a fresh Stripe Checkout link. A member is told to ask an admin.
- **`get_my_plan`** and a new plan screen (`ui://stockroom/plan.v3.html`). There is no checkout inside the screen.
- **`upgrade_plan`** (owners and admins only).
  - It records the Stripe Checkout session against the company in Neon first.
  - It then sends the person to Stripe with a URL-mode elicitation, or a plain link where the app has no URL mode.
  - The plan changes only on the webhook.
- **Stripe webhook** at `POST /stripe/webhook`. It checks the signature and finds the company from our own record of the session. It never uses metadata. It applies each event once and ignores older events. A cancellation moves the company to Free, and queued imports and reports stop at their next step.
- **`npm run stripe:setup`** and **`npm run stripe:webhook`** (test mode only). They make the prices with lookup keys and the webhook endpoint. The webhook secret goes straight into the deploy's secrets file and is never printed.
- **[DISTRIBUTION.md](DISTRIBUTION.md)**:
  - the Claude and ChatGPT directory checklists
  - privacy policy and terms drafts
  - the reviewer test-account plan and the screenshot list
  - the ChatGPT listing setting (`SHOW_UPGRADE_LINKS = "off"` keeps the limits but drops plans and links, OpenAI guidelines 5.1)
  - what is still missing before a real submission
- **Tests:** 567 pass, including 22 new billing tests in `test/billing.test.ts`:
  - a member's upgrade is refused
  - company A's Checkout can't change company B's plan, even with B in the metadata
  - a duplicate event changes the plan once
  - an older event arriving later is ignored
  - 20 concurrent calls can't pass the limit
  - a cancellation stops a queued import
  - URL elicitation and the link fallback
  - the costly-report confirm
  - the ChatGPT setting
  - usage is counted per company

  Typecheck, `check:security` and `check:architecture` pass.

## Deploy

- Production only, as in step 19 (the free plan's Hyperdrive and D1 limits). With my OK, the step 16 Hyperdrive pair and the `learn-mcp-step-11-auth` D1 were deleted to make room.
- Neon branch `step-20` (from `step-19`):
  - migration 0016 applied to both databases
  - app role reset
  - role check passed. It now allows exactly two narrow `SECURITY DEFINER` lookups for the webhook, and checks their bodies.
- Stripe: test sandbox only, with a restricted key ("full access except sensitive operations"). Team and Business prices, and a webhook for the three events the server uses.
- Deployed versions b4604d47, then 993ab070 (logs the reason when a Checkout link can't be made). The smoke test passed. An unsigned webhook call gets 400.
- Companies:
  - John's company is on the shared tier.
  - Shoaib's company is dedicated.
  - Each has 244 sample orders and the policy passages.
- `.dev.vars.production` was deleted after the deploy.

## Test results (2026-12-12)

To reach the limit without hundreds of calls, I lowered limits in Neon for a few minutes and then put them back (Free 300, Team 5,000):
- Free went to 20, then to 3.
- Team went to 5, for John's limit screenshot only.

| App | User | Test | Result |
| --- | --- | --- | --- |
| ChatGPT | Shoaib | `get_my_plan` on Free | plan screen: Free, 0 of 20 used |
| ChatGPT | Shoaib | `list_orders` until the limit | "Monthly limit reached", 3 of 3, with an "Upgrade plan (Stripe test mode)" button |
| ChatGPT | Shoaib | paid with the 4242 test card | webhook applied within a second; `get_my_plan` showed Team, active, 3 of 5,000 |
| Claude | John | paid with the 4242 test card | webhook applied; `get_my_plan` showed Team, active, 3 of 5,000 |
| Claude | John | `list_orders` with Team set to 5 | "Monthly limit reached" with an "Upgrade on Stripe" link to Business |

**Checked in Neon after each payment:**
- `company_billing` showed Team and active.
- `stripe_events` had one `applied` row.
- The Checkout session was marked completed.
- Each company's row is in its own database (shared or dedicated).

Screenshots: [claude.png](claude.png) and [chatgpt.png](chatgpt.png).

## What went wrong, and what I learned

- **"No link shows."** At first I thought the Checkout link was broken. It wasn't: only 1 of 20 calls had been used, and the link appears only at the limit or on `upgrade_plan`. While checking, I saw the server hid the reason if a link ever failed. It now logs it (`checkout_error`), without secrets.
- **Claude noticed my test trick.** When the limit dropped from 5,000 to 5, Claude told John the numbers didn't add up, and advised asking support before paying again. That is the right behaviour for a real user, and a reminder to never change a paying company's limits without telling them.
- **The plan copy lasts 5 minutes.** The usage counter keeps the plan for 5 minutes, so a limit changed directly in Neon takes up to 5 minutes to apply. The webhook updates it at once, which is the path that matters.
- **The Stripe key page.** Stripe now asks how a key will be used. "Full access" is marked high risk, so I used "full access except sensitive operations". The server accepts `rk_test_` and `sk_test_` keys, and refuses live keys.
- **Not changed:** `ARCHITECTURE.md` and its check. The new code follows the existing rules: tools don't import the database driver, and only the tenant module sets the tenant. The webhook's no-tenant lookup lives in `tenant.ts` and `tenant-router.ts`.

## Reflection

_To write: what I learned, what was hard and how I got past it, what I will learn next on my own._
