# Billing: plans, limits and Stripe (extra C)

This page explains how Stockroom Inventory charges companies, how each tool call is counted, and how a payment changes a company's plan. It reuses step 20's billing, with Inventory's own prices. Stripe runs in **test mode only**: `src/stripe.ts` refuses any key that is not a test key.

## The three plans

| Plan | Price a month | Tool calls a month | Who it is for |
| --- | --- | --- | --- |
| Free | $0 | 300 | One person trying it on a small shop |
| Team | $49 | 5,000 | A shop or small distributor: a manager and a few staff recording sales, counts and orders every day |
| Business | $149 | 25,000 | A distributor with a warehouse team and several managers approving orders |

The plans live in the `plans` table in Neon (migration `0003_billing.sql`), so the server and Stripe agree. Each paid plan has a Stripe price with a fixed *lookup key* (`inventory_team_monthly`, `inventory_business_monthly`), made by `npm run stripe:setup`.

**Why these numbers.** A tool call costs us very little (one Worker request and one small Neon query; a purchase order also starts one Workflow run that mostly sleeps). So the price follows the value to the customer, not our cost. One avoided stock-out of a fast seller, or one order not placed twice, is worth more than $49 to a shop. A busy shop records about 30 to 60 changes a day plus questions, which is about 1,500 to 3,000 calls a month, well inside Team. Business is ten times the calls for three times the price, for a team of 10 or more. The full reasoning, with the client, is in `CLIENT.md`.

## How usage is counted

- Every tool call counts **1**, except `get_my_plan`, `upgrade_plan` and `list_my_companies`. Those stay free, so a company at its limit can still see its plan and upgrade.
- The purchase-order Workflow's own work (reminders, sending, expiry) is not counted: it is the server's work, not the customer's.
- The count is kept in a Durable Object for each company, named `org:<orgId>:company` from the verified token (`src/usage.ts`). Calls are handled one at a time, with no `await` between reading the count and writing it, so 20 calls at the same moment cannot pass the limit together.
- The guard (`src/guard.ts`) checks the count **before** a tool runs. A call over the limit does nothing and is not counted.
- The count starts again on the 1st of each month (UTC).

## At the limit

The tool answers with a clear message: how many calls were used, when the count starts again, and what to do next.

- For a **manager**, it also gives a fresh Stripe Checkout link for the next plan up. The link opens on Stripe's own page, outside the chat.
- For **staff**, it says to ask a manager. No payment link is shown.

## Upgrading

1. The person asks to upgrade. The model calls `upgrade_plan` with `team` or `business`. Only managers may do this (staff get a permission error).
2. The server creates a Stripe Checkout session and **records its ID against the company in Neon** (`checkout_sessions`) before it shows the link.
3. In an app that supports URL-mode elicitation, the server answers `input_required` with a URL request to Stripe's page. In other apps it returns a plain link. The server never asks for card details.
4. The person pays on Stripe's page. Stripe sends them back to `/billing`, which only says the plan changes as soon as Stripe confirms.
5. **Only the webhook changes the plan.**

## The webhook (`POST /stripe/webhook`)

- It checks the `Stripe-Signature` header (HMAC-SHA256 with the webhook secret, at most 5 minutes old). Anything else gets `400`.
- It finds the company from **our own record** of the Checkout session, or of the subscription that session started. It never uses `metadata` or `client_reference_id`, because the person or the page could set those.
- Row-level security hides `checkout_sessions` until a company is set, so the lookup uses two narrow `SECURITY DEFINER` functions. Each takes one Stripe ID and returns one company ID, nothing more. The role check (`scripts/role-check.ts`) allows exactly these two.
- Then it sets that company with the normal tenant helper, as a service identity (`stripe-webhook`), and applies the change.
- **Once only:** the event ID is stored in `stripe_events`, so the same event a second time changes nothing.
- **In order:** an event older than the last one applied is stored as `ignored_old` and changes nothing.
- A cancelled or unpaid subscription moves the company back to Free.

## Stripe keys

The keys never go in chat or in git.

- **On your computer:** `STRIPE_SECRET_KEY` (starts `sk_test_`) goes in `.dev.vars`.
- **For a deploy:** `npm run stripe:webhook -- --staging` (or `npm run stripe:webhook` for production) creates the webhook endpoint for that stage's address. It writes both keys into `.dev.vars.staging` (or `.dev.vars.production`) without printing them. That file is used once by the deploy, then deleted.
- **To change a key later:** run this in your own terminal, and paste the value at the prompt (`--mode staging` for staging):

```powershell
npx cf workers secrets update STRIPE_SECRET_KEY --mode live
```

```powershell
npx cf workers secrets update STRIPE_WEBHOOK_SECRET --mode live
```

## Tests

`test/billing.test.ts` covers:

- `get_my_plan` shows the plan and this month's use, and is not counted
- at the limit, a clear message and an upgrade link for a manager, and no link for staff
- 20 concurrent calls cannot pass the limit, and each company is counted on its own
- staff cannot upgrade
- URL-mode elicitation to Stripe, and a plain link for apps without it
- a bad signature changes nothing
- a session recorded for company A cannot change company B's plan, even when the metadata names B
- a duplicate event changes the plan once, and an older event that arrives later does not undo a newer one
- the ChatGPT listing setting (`SHOW_UPGRADE_LINKS=off`) keeps the limit but drops the links
