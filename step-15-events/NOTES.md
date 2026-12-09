# Step 15 notes

**Live server:** https://learn-mcp-step-15.shoaib76-mcp.workers.dev/mcp

The step 14 sales server, plus the **MCP Events extension** (`io.modelcontextprotocol/events`, Beta). The server now tells apps when something happens in the company: a new order (`order.created`), or the month's sales reaching the company's target (`sales.threshold_reached`).

## What I built

| Method or tool | What it does |
| --- | --- |
| `events/list` | The two events, what each one carries (a JSON schema), and how they can be delivered: `poll` or `webhook` |
| `events/poll` | "What happened since this cursor?" A `null` cursor means "from now on". The answer has the events, a new cursor, `hasMore`, and `nextPollMs` (30 seconds) |
| `events/subscribe` | "POST each new event to this https address" (a webhook), for up to one day. The app refreshes it before `refreshBefore` |
| `events/unsubscribe` | Stops a webhook. Doing it twice is fine |
| `events/stream` | Push over one long-open request. **Not offered**: it answers with the extension's `Unsupported` error (-32026). The server keeps nothing between requests, so poll and webhook do the same job |
| `list_recent_events` (tool) | The same events for apps without the extension, with a cursor to ask "only newer than last time" |

The server now has **31 tools** (still 14 that change things) and 4 screens.

**What the events carry.** `order.created`: order number, date, customer name, total, currency and number of lines. Never the customer's email. `sales.threshold_reached`: the month, its total, the target, the currency and the number of orders. The target is the existing `sales_threshold` setting (0 means off).

## How an event travels

1. `create_order` (or `submit_draft`) saves the order **and its event in the same transaction**, in a new `events` table in Neon (the "outbox"). If the order is rolled back, so is the event. Saving the same form twice gives one order and one event.
2. In the same transaction, if this order takes the month from under the target to at or over it, a `sales.threshold_reached` event is saved. A unique key (`threshold:2026-12`) makes it **once a month at most**. Bulk imports (step 12) also check the target.
3. After the commit, the tool puts a small "publish" message on a new queue, `learn-mcp-step-15-events`. The tool never waits for an app.
4. The queue consumer takes the unsent events, finds the webhooks that want each one, and queues one "deliver" message per event and webhook. So one slow or broken app never delays another.
5. "Deliver" signs the event and POSTs it. On a failure it tries again (4 more times, a minute apart). A 410 or 413 answer is never retried.

Polling apps (and `list_recent_events`) read the `events` table directly, so they see an event at once, even if the queue is slow.

If the queue cannot be reached after an order, the event is still safe in Neon. A **5-minute sweep** (an alarm in the company's Durable Object, while it has webhooks) sends anything left behind. The sweep has no person behind it, so it runs as a service identity, `service:events`.

## Webhooks are checked carefully

A webhook makes my server call an address someone else chose. That is risky (SSRF: tricking a server into calling its own private network), so:

- Only `https`, port 443, no user name or password in the address.
- The address must be public. Private, loopback, link-local and cloud-metadata addresses (for example `10.x`, `127.0.0.1`, `169.254.169.254`, `::1`, and IPv4 hidden inside IPv6) are refused. Names are looked up (DNS over HTTPS) and refused if any answer is private.
- The check runs again **before every delivery**, because a name can change what it points to later.
- Redirects are never followed.
- **Verification handshake** before a webhook is saved: the server POSTs a signed random challenge, and the address must send the same challenge back (compared in constant time). So nobody can point events at someone else's server.
- Every POST is signed the Standard Webhooks way (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<HMAC-SHA256>`), with the secret the app gave (`whsec_...`, 24 to 64 bytes). The `webhook-id` is the event's id, so an app that gets a copy twice can drop it.

**What is left (residual risk).** Between my DNS check and Cloudflare's own lookup, a name could change (DNS rebinding). Cloudflare Workers cannot reach my private network anyway, so the damage is small, but I note it.

## Where subscriptions live: one Durable Object per company

The step README suggests each user's `UserState` object. I used a new Durable Object, `CompanyEvents`, **one per company** (named `org:<orgId>` from the verified token).

- **Why:** `sales.threshold_reached` goes to everyone in the company who subscribed. With one object per company, the sender asks one place "who wants this?". With one per person, it would have to know every member and ask each of them.
- **The price:** this one object holds every member's webhooks, so it must keep them apart itself. Each subscription records its user. Its id is built from the user, the address, the event and the arguments, so a colleague who unsubscribes the same address removes only their own.
- It also remembers which events each webhook already got (no double sends), and which addresses passed the handshake (for one day).

## Tenant isolation

- Every event row has `org_id`, under the same forced row-level security as the other business tables. `events` is on the role check's list.
- The company comes only from the token. No method or tool takes a company or a user.
- Another company polls, lists and gets webhooks for **none** of these events, even from cursor `e1.0`. A test checks it, and the data matrix test now also covers `list_recent_events`.
- A dedicated company's events live in its own database (Shoaib's are in `stockroom_enterprise`).
- **Authority at run time:** before each delivery, the server checks in D1 that the subscriber is still a member. A removed member gets nothing, and their subscription is deleted. A forged delivery message naming another user is ignored.

When I broke each of these checks on purpose (the membership check, the user check, the duplicate check, the challenge check, the DNS check, the per-target threshold), a test failed every time.

## Client support

| App | Events | What happens |
| --- | --- | --- |
| Claude (claude.ai) | No (the client matrix has no Events entry for Claude) | Uses `list_recent_events`, and keeps the cursor between questions. It even checked by itself after an order |
| ChatGPT | Webhooks only, and only in "Work chats" on some plans | My chats showed no way to subscribe, so ChatGPT also used `list_recent_events`. It kept the cursor between questions by itself (`e1.1`, then `e1.2`, then `e1.4`) |

Neither app sends `events/poll` or `events/subscribe` today, so those paths are proven by the automated tests (with a fake webhook), and the live apps use the fallback tool. The events themselves are the same in all three ways.

## Test results

**Automated:** `npm test` passes **482 tests in 16 files**, 71 of them in `test/events.test.ts`. The typecheck is clean. The tests use a fake webhook: they check the signature, the handshake, retries, redirects, private addresses, duplicates, and a removed member.

**Live, on the deployed server** (9 December 2026, demo data plus today's orders):

| Test | John in Claude (shared database) | Shoaib in ChatGPT (dedicated database) |
| --- | --- | --- |
| Set the target to 500 | Saved | ChatGPT asked to confirm, and I did not answer, so nothing was saved (the confirmation working as it should) |
| Order SO-0245, Karachi Foods, 2 × Basmati Rice 5kg | $27.50, one `order.created` event | $27.50, one `order.created` event |
| "What's new?" | 1 event, the Karachi Foods order | 1 event, the Karachi Foods order, cursor `e1.1` |
| Order SO-0246, Lahore Mart, 40 × Basmati Rice 5kg | $550.00. December at $577.50, over $500: "target reached" event | $550.00, one `order.created` event |
| "Only events since last time" | SO-0246 and "target reached for 2026-12" | SO-0246 only (cursor `e1.1` to `e1.2`) |
| Raise the target to 700, then order SO-0247 (11 × rice, $151.25, December at $728.75) | No new event: see "A bug the live test found" below | Target saved after I confirmed, then `order.created` and "target reached for 2026-12" (target 700), cursor `e1.2` to `e1.4` |
| After the fix: target 900, then order SO-0248 (13 × rice, $178.75, December at $907.50) | `order.created` and "target reached" (target 900) | |

In the database, every event was handed to the queue within about 4 seconds of the order.

Screenshots: [claude.png](claude.png) and [chatgpt.png](chatgpt.png).

## A bug the live test found

In Claude, John's company reached its $500 target (one event). Then I raised the target to $700, and reaching $700 gave **no** event. The reason: I allowed one "target reached" event per month, with the unique fact `threshold:2026-12`. So the second one was quietly skipped.

The fix: the fact is now `threshold:<month>:<target>`, so there is one event per month **for each target**. Reaching the same target again never repeats, but reaching a raised target is news. I added a test for this (it fails with the old code), redeployed, and the $900 test in Claude then gave its event.

Claude also noticed that the cursor jumped from `e1.4` to `e1.7` while showing 2 events, and thought an event might be hidden. Nothing was hidden: the skipped insert above still used up a number (Postgres does this, and a rolled-back transaction does it too). The tool's description now says the cursor is a position, not a count, and can skip numbers.

## Resources made for this step

| What | Name |
| --- | --- |
| Worker | `learn-mcp-step-15` |
| Queues | `learn-mcp-step-15-order-imports`, `learn-mcp-step-15-order-imports-dlq` and, new, `learn-mcp-step-15-events` (binding `EVENTS`) |
| Durable Objects | `UserState` (binding `USER_STATE`) and, new, `CompanyEvents` (binding `COMPANY_EVENTS`) |
| Workflow | `learn-mcp-step-15-sales-reports`, binding `SALES_REPORTS` |
| D1 (sign-in data and the tenant directory) | `learn-mcp-step-15-auth` |
| KV (settings cache) | `learn-mcp-step-15-cache` |
| Neon | project `learn-mcp-2`, branch `step-15` (from `step-14`), with `neondb` and `stockroom_enterprise`; new migration `0015_events.sql` |
| Hyperdrive (caching off) | one for the shared database, one for the dedicated database |

## Project defence

Step 15 is a milestone. Video link: ...

## Reflection

<!-- Write these three lines yourself, in your own words. -->
What I learned: ...
What was hard, and how I got past it: ...
What I will learn next on my own: ...
