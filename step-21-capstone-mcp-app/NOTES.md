# Step 21 notes: Stockroom Inventory (capstone)

**Live MCP URL:** https://learn-mcp-step-21.shoaib76-mcp.workers.dev/mcp
Staging: https://learn-mcp-step-21-staging.shoaib76-mcp.workers.dev/mcp

**Demo video:** — link to add
**Project defence video:** — link to add

## What I built

Stockroom Inventory is Stockroom's next product: an AI-native stock and purchasing app for small distributors and shops. Staff and managers run the stockroom by asking Claude or ChatGPT, and the model picks the screen: a stock table, a reorder form, a purchase-order card or a dashboard. It started from a copy of my step 20 server (sign-in, companies, the guard, confirmations, Durable Objects, Workflows, billing, CI/CD), with all the sales tools removed and the inventory product built on top.

- 28 tools (11 read, 7 staff writes, 10 manager-only), 5 screens, 9 business tables in Neon with row-level security forced.
- 235 tests pass; type-check, `check:security` and `check:architecture` pass (2026-12-12).

## Core rows, and where each one is

| Core requirement | Where |
| --- | --- |
| Remote server, good tools | `src/inventory-tools.ts`, `src/po-tools.ts`, `src/dashboard-tool.ts`: every input a tight Zod schema, annotations set, structured output plus a short text, recoverable errors ("not found ... list_products shows the SKUs") |
| Sign-in, many companies | Better Auth on D1 with the organization plugin; manager = admin, staff = member; roles read from D1 on every call |
| Tenant isolation everywhere | Company only from the token; RLS forced on all 9 tables; company in every foreign key; Durable Object names and Workflow run ids built by tenant helpers; `test/tenancy/cross-tenant.test.ts` and `test/data-matrix.test.ts` |
| Business data in 3NF | `db/migrations/0002_inventory.sql`: suppliers, products, stock_movements (append-only ledger; stock on hand is a SUM, never stored), purchase_orders, purchase_order_lines, company_settings |
| Screens chosen from intent | `widgets/`: stock-table, reorder-form, po-card (Approve and Book delivery buttons), dashboard (up to 4 panels the model picks), plan |
| Safe against attack | `SECURITY.md` (11 risks, each with its test), token audience check, `TOOL_LEVELS`, typed-word confirmations, and `test/injection.test.ts` with instructions hidden in supplier terms, a PO note and a product name |
| Proven and observable | 235 tests, `evals/prompts.json` (25 prompts), audit log line per call, `po_run` lines from the Workflow, traces; `OBSERVABILITY.md` |
| Production | staging and production Workers, `.github/workflows/step-21.yml`, `RELEASE.md` (checklist, rollout, rollback) |
| A price | below, and `CLIENT.md` section 3 |

## Architecture

```mermaid
flowchart LR
  subgraph Apps
    C[Claude: claude.ai, Desktop]
    G[ChatGPT]
  end
  subgraph Worker["Cloudflare Worker learn-mcp-step-21"]
    A["/mcp + OAuth (Better Auth)"]
    GU["Guard: role level, call limit, monthly usage, audit"]
    T["Tools: stock, suppliers, purchase orders, draft, dashboard, company, billing"]
    W["Screens (ui:// widgets)"]
    R["Tenant router: databaseFor(tenant)"]
    WF["PurchaseOrderWorkflow (one run per order)"]
    US["UserState DO: PO draft, write limit"]
    CU["CompanyUsage DO: monthly calls"]
    SW["/stripe/webhook"]
  end
  D1[(D1: users, companies, roles)]
  HD[Hyperdrive] --> N[(Neon stockroom-inventory: 9 tables, RLS forced)]
  S[Stripe test mode]

  C --> A
  G --> A
  A --> GU --> T
  T --> W
  T --> R --> HD
  T --> US
  GU --> CU
  T -- start / wake --> WF
  WF -- re-check maker and approver --> D1
  WF --> R
  A --> D1
  T -- Checkout --> S
  S --> SW --> R
```

**How a purchase order moves.** Staff make it (`create_purchase_orders` or the draft): it is saved in Neon as `awaiting_approval` (or `approved` by the server if under the company's limit), then its Workflow run starts. The run waits for a manager a day at a time, with a reminder each day, and expires after 3 reminders. A manager's approval is written to Neon first; the tool then only wakes the run, which reads the truth from Neon. Right before sending, the run checks in D1 that the maker is still a member and the approver still a manager. Then it marks the order sent with an expected date, and waits for `confirm_delivery`, with reminders when the delivery is late.

## The extras I chose

| Extra | The client's need | Why something simpler is not enough | What it costs to run |
| --- | --- | --- | --- |
| **A. Multi-step job with waiting** (Workflows) | Staff order, a manager approves, the order goes out, and someone must chase late approvals and late deliveries | A status column alone forgets to chase: nothing wakes up after a day. A cron job would need its own table of "what is waiting" and would not re-check the people right before sending. A Workflow sleeps for days for free and retries each step | Tiny: a run is a few steps over days and sleeps in between; within the Workers Paid allowance (500,000 steps a month) |
| **B. Consistent per-user state** (Durable Objects) | Staff walk the shelves and add to an order over an hour, across several messages and chats; and one person must not flood the server with writes | Keeping the draft in the chat loses it in a new chat and lets the model change it. A Neon table would need locks for two quick adds at once. A Durable Object handles one call at a time for that person, so two adds never lose an item, and it counts writes exactly | Tiny: one small object per active person, deleted 24 hours after the last change |
| **C. Self-serve plans and billing** (Stripe) | Stockroom sells to many small shops; each must be able to start free and upgrade without a call | Invoicing each shop by hand does not scale past a few customers, and nothing would stop a free account using the server without limit | Stripe's fee per payment (about 2.9% + 30 cents); the usage counter is one Durable Object per company |

**Fallbacks.** The Workflow and Durable Objects are inside my server, so every client gets them. Confirmations fall back to two calls in apps without forms (ChatGPT). Upgrading falls back to a plain link in apps without URL elicitation. Screens fall back to the same data in text where an app shows no widgets.

## Extras not chosen (one line each)

- **Reference data and starter prompts:** the model reads suppliers and products through tools already, and prompts are rarely used by clients.
- **Company sign-in (SSO):** small shops have no identity provider; email sign-in is enough until a bigger customer asks.
- **Enterprise tier:** no customer needs a separate database; shared tables with forced RLS are proven by the tests.
- **Search by meaning:** the product answers from its own tables, not from documents; SKUs and exact names are enough.
- **Workers KV:** settings are one small row read from Neon; a cache would add a staleness bug for no speed a person would notice.
- **Skills (know-how):** the reorder rules are simple and live in the tools (reorder point and quantity); a skill would only work in Claude.
- **Background work (Queues):** the first customers set up a few dozen products by hand; a CSV import comes when a customer has hundreds.
- **Tasks:** no job runs long enough inside one request; the Workflow is followed through the order card instead.
- **Events:** neither Claude nor ChatGPT subscribes to events yet; the dashboard and reminders cover "what is late".
- **Directory listing:** first customers connect it as a custom connector; listing waits for a month of real use (`DISTRIBUTION.md`).

## Setup for a new client

1. The owner opens the `/mcp` address in Claude (Settings, Connectors, Add custom connector) or ChatGPT (Plugins, developer mode), and signs up. Their company is made, with them as manager.
2. In the chat: "Add a supplier ..." and "Add a product ..." for each one, with its reorder point, order quantity and what is on the shelf now (`add_supplier`, `add_product`). For a trial, I can load the sample data instead: `npm run db:seed -- <owner's email> --production`.
3. "Let orders under 200 go through without my approval" if they want an auto-approve limit (default 0: the manager approves everything).
4. "Invite <email> as staff" for each staff member; they open the link and sign up.
5. Staff connect the same address in their own app.

## Known limits

- The server does not email the supplier: the order card shows the message, and a person sends it.
- One stock location per company; no barcodes; no import of an existing spreadsheet yet.
- The two-call confirmation in ChatGPT trusts the model to ask the person; Claude shows a real form.
- The 100-calls-in-10-seconds limit is per Cloudflare location, so it is approximate.
- Everything in `SECURITY.md` section 8.

## Test results

**Automated (2026-12-12):** `npm run typecheck` clean; `npm test` 15 files, 235 tests passed; `npm run check:security` passed (71 files); `npm run check:architecture` passed, and the two new rules were each shown to fail on a planted break, then the break was undone.

**Live test (production, 2026-12-12).** Deployed 15:55 UTC; the smoke test passed on staging and production. John (manager, Claude) and Shoaib (manager, ChatGPT) each signed up and got the sample stock (24 products). In both apps, the same four requests opened the four screens (`claude.png`, `chatgpt.png`):

| Request | Claude (John) | ChatGPT (Shoaib) |
| --- | --- | --- |
| What do we have in stock? | `list_products`, stock table: 24 products, 5 low, 1 out | same |
| What should we reorder this week? Let me fill in the order. | `open_reorder_form`, 6 products; pressing the button made PO-1002 to PO-1006, one per supplier | same |
| Show me purchase order PO-1002 (then Approve) | `get_purchase_order`, card; after Approve it showed "approved, being sent", then sent | card with Approve; after approval: sent, expected 2026-12-15 |
| How is our stock looking overall? Give me a dashboard. | `show_inventory_dashboard`: KPIs, stock value by supplier, low stock, open orders | same panels, another order |

Checked in the database afterwards: in both companies PO-1002 is `sent` with an expected date and PO-1003 to PO-1006 wait for approval, and each company has its own numbers (the two never see each other's orders).

**Evaluation (25 prompts, `evals/manual.md`):** first runs on 2026-12-12 in claude.ai and ChatGPT called the tools straight from the pasted list, so they prove the tools work but not tool choice (details in `evals/manual.md`). The four screen prompts were tested properly, in new chats, in both apps. I chose not to run the other 21 as separate chats before the deadline, so their tool choice is not measured yet; that is the first thing to do after submission.

| App | First pass | Final |
| --- | --- | --- |
| claude.ai (John) | 4 / 4 real (21 as direct tool calls: tools worked) | — |
| Claude Desktop (John) | not run | — |
| ChatGPT (Shoaib) | 4 / 4 real (direct tool calls: tools worked, except p10 to p13 and p22 not run) | — |

**Cross-client test plan (`TEST-PLAN.md`):** — to run on staging, then production.

## Three-minute demo script

1. **(0:00) The problem, 20 seconds.** "A shop owner keeps stock in a register. Fast sellers run out, orders go by phone, nobody knows what is late."
2. **(0:20) "What's running low?"** in Claude: the stock table appears, Saffron is out, rice is low.
3. **(0:45) "We just sold 12 packs of Red Chili Powder."** The number goes down; try selling more than we have: refused.
4. **(1:05) "What should we reorder this week?"** The reorder form appears with suggested quantities by supplier. Change one, press Create purchase orders: two orders, waiting for a manager.
5. **(1:35) As a staff member, "Approve it":** refused, only managers. As the manager, open the order card and press **Approve**; a few seconds later it shows **sent**, an expected date and the message for the supplier.
6. **(2:10) "The delivery arrived, 70 of the 80."** Stock goes up by 70.
7. **(2:30) "How is our stock looking?"** The dashboard: stock value, low and out, late deliveries.
8. **(2:45) Same question in ChatGPT as another company:** different products, none of the first company's. "Each shop sees only its own data. Team plan, USD 49 a month."

## Price

**Team: USD 49 a month** (Free: 300 calls; Business: USD 149). Hosting is shared: Cloudflare Workers Paid USD 5 a month for the whole account, Neon pay-as-you-go about USD 3 to 10 a month at low traffic, so about USD 1 to 2 per customer at 10 customers, plus Stripe's fee (about USD 1.72 on USD 49). The price follows the value: one avoided stock-out or one order not placed twice is worth more than USD 49 to a shop, and it is far below a clerk's time for the same counting and chasing. Details and sources in `CLIENT.md`. Prices were checked on 2026-12-12 on [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [Workflows pricing](https://developers.cloudflare.com/workflows/reference/pricing/) and Neon's pricing FAQ pages.

## Required reading: Sell the work, not the software

— my paragraph after reading the four pages: which service I would sell first, to whom, and at what price per result.

## Practice questions

Practice: —

## Reflection

- What I learned: ...
- What was hard and how I got past it: ...
- What I will learn next on my own: ...
