# Billing: plans, limits and Stripe (step 20)

This page explains how Stockroom charges companies, how each tool call is counted, and how a payment changes a company's plan. Stripe runs in **test mode only**: `src/stripe.ts` refuses any key that is not a test key.

## The three plans

| Plan | Price a month | Tool calls a month | Sales reports | Bulk imports |
| --- | --- | --- | --- | --- |
| Free | $0 | 300 | No | No |
| Team | $19 | 5,000 | Yes | Yes |
| Business | $79 | 25,000 | Yes | Yes |

The plans live in the `plans` table in Neon (migration `0016_billing.sql`), so the server and Stripe agree. Each paid plan has a Stripe price with a fixed *lookup key* (`stockroom_team_monthly`, `stockroom_business_monthly`), made by `npm run stripe:setup`.

**Why these numbers.** A normal tool call costs us very little (one Worker request and one small Neon query). The costly things are reports and imports: they run for minutes, read every order and use Workflows and Queues. So Free covers a person trying the server, and the costly work starts at Team. Business is for a company with many staff using the assistant every day.

## How usage is counted

- Every tool call counts **1**, except `get_my_plan`, `upgrade_plan` and `list_my_companies`. Those stay free, so a company at its limit can still see its plan and upgrade.
- A sales report counts **50 more per month it covers**. A year-long report is therefore 600 calls, which is 12% of Team.
- The count is kept in a Durable Object for each company, named `org:<orgId>:company` from the verified token (`src/usage.ts`). Calls are handled one at a time, and there is no `await` between reading the count and writing it. So 20 calls at the same moment cannot pass the limit together (there is a test for this).
- The guard (`src/guard.ts`) checks the count **before** a tool runs. A call over the limit does nothing and is not counted.
- The count starts again on the 1st of each month (UTC).
- If a report does not start after all (no orders that year, or the same report is already running), its calls are given back.

## At the limit

The tool answers with a clear message: how many calls were used, when the count starts again, and what to do next.

- For an **owner or admin**, it also gives a fresh Stripe Checkout link for the next plan up. The link opens on Stripe's own page, outside the chat.
- For a **member**, it says to ask an owner or admin. No payment link is shown.

## A costly action is confirmed first

A report that uses **10% or more** of the plan's monthly calls asks first, and says how much it uses, for example "600 of the 5,000 calls in your Team plan this month (12%)". This uses the step 16 sealed confirmation: a form in apps that can show forms, and a typed word in apps that cannot.

## Upgrading

1. The person asks to upgrade. The model calls `upgrade_plan` with `team` or `business`. Only owners and admins may do this (a member gets a permission error).
2. The server creates a Stripe Checkout session and **records its ID against the company in Neon** (`checkout_sessions`) before it shows the link.
3. In an app that supports URL-mode elicitation, the server answers `input_required` with a URL request to Stripe's page. In other apps it returns a plain link. The server never asks for card details.
4. The person pays on Stripe's page. Stripe sends them back to `/billing`, which only says "your plan changes within a minute".
5. **Only the webhook changes the plan.**

## The webhook (`POST /stripe/webhook`)

- It checks the `Stripe-Signature` header (HMAC-SHA256 with the webhook secret, at most 5 minutes old). Anything else gets `400`.
- It finds the company from **our own record** of the Checkout session, or of the subscription that session started. It never uses `metadata` or `client_reference_id`, because the person or the page could set those.
- Row-level security hides `checkout_sessions` until a company is set, so the lookup uses two narrow `SECURITY DEFINER` functions. Each takes one Stripe ID and returns one company ID, nothing more. The role check (`scripts/role-check.ts`) allows exactly these two, with exactly these bodies.
- Then it sets that company with the normal tenant helper, as a service identity (`stripe-webhook`), and applies the change.
- **Once only:** the event ID is stored in `stripe_events`, so the same event a second time changes nothing.
- **In order:** an event older than the last one applied is stored as `ignored_old` and changes nothing.
- A cancelled or unpaid subscription moves the company back to Free.
- Queued imports and running reports check the plan again before their next step, so a cancellation stops them.

## Stripe keys

The keys never go in chat or in git.

- **On your computer:** `STRIPE_SECRET_KEY` (starts `sk_test_`) goes in `.dev.vars`.
- **For the deploy:** `npm run stripe:webhook` creates the webhook endpoint. It writes both keys into `.dev.vars.production` without printing them. That file is used once by the deploy, then deleted.
- **To change a key later:** run these in your own terminal, and paste the value at the prompt:

```powershell
npx cf workers secrets update STRIPE_SECRET_KEY --mode live
```

```powershell
npx cf workers secrets update STRIPE_WEBHOOK_SECRET --mode live
```

## Tests

`test/billing.test.ts` covers:

- a member's upgrade is refused
- a session recorded for company A cannot change company B's plan, even when the metadata names B
- a duplicate event changes the plan once
- an older event that arrives later does not undo a newer one
- 20 concurrent calls cannot pass the limit
- a cancellation stops a queued import
- the bad-signature, URL elicitation, link fallback, confirm, refund and ChatGPT-setting cases
- each company's usage is counted on its own
