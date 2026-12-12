# Distribution: listing Stockroom in Claude and ChatGPT (step 20, kept for reference)

> **Not one of the capstone's chosen extras.** Stockroom Inventory's first customers connect it as a **custom connector**: we give each customer the `/mcp` address and they sign in with their own account. A public directory listing waits until the first paying customers have used it for a month (see `NOTES.md`, "Extras not chosen"). The plan below is step 20's preparation for the sales server, kept so the listing can start from it later. Where it says "Stockroom" it means the step 20 sales server, not Inventory; the privacy policy, listing text and screenshots must be rewritten for Inventory before any submission.

This page is the plan for listing the Stockroom sales server in **Claude's Connectors Directory** and **ChatGPT's plugin directory**. It has the checklist for each directory, drafts of the privacy policy and terms, a plan for the reviewer's test account, and the screenshots each directory needs. Nothing has been submitted: this is the preparation, as step 20 asks.

Sources, read on 2026-12-12:
- [Claude: submission](https://claude.com/docs/connectors/building/submission)
- [Claude: review criteria](https://claude.com/docs/connectors/building/review-criteria)
- [OpenAI: plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines)
- [OpenAI: plugin submission](https://developers.openai.com/plugins/deploy/submission)
- the `build-mcp-app` skill's directory checklist (`.claude/skills/build-mcp-app/references/directory-checklist.md`)

## Public listing or custom connector?

Stockroom sells to many small distributors and retailers, so a **public listing** makes sense: a new customer finds it in the directory and signs up. A client who wants a server only for their own staff gets a **custom connector** instead: we share the `/mcp` URL, and their company's sign-in (SSO from step 4) does the rest.

## 1. Claude Connectors Directory checklist

| Requirement | Status | Where |
| --- | --- | --- |
| Remote server at a stable `https://` URL | Done | `https://learn-mcp-step-21.shoaib76-mcp.workers.dev/mcp` after the deploy |
| OAuth 2.0 (no static tokens) | Done | Better Auth OAuth with CIMD, step 4 |
| Every tool has a `title` and `readOnlyHint` or `destructiveHint` | Done | Tests in `test/sales.test.ts` check every tool |
| `openWorldHint: true` on a tool that reaches an outside system | Done | `upgrade_plan` (Stripe) |
| Tool names of 64 characters or fewer, snake case | Done | 34 tools, longest is `update_company_playbook` |
| Read and write split; no catch-all tool, no SQL input | Done | Test: "none takes SQL or a company" |
| Descriptions accurate, with no instructions to call other tools for promotion | Done, review again before submitting | `src/*-tools.ts` |
| Every tool answers valid input with a real result, not "Internal Server Error" | Done | `databaseError` gives a clear, recoverable message |
| No money transfers | Done | Payment happens only on Stripe's page. No tool moves money |
| Widgets: height 500px or less, no nested scroll, light and dark themes | Done in steps 9 and 19; check the new plan screen | `widgets/plan.tsx` |
| External links opened by the host (`app.openLink`) | Done | The plan screen has no checkout link at all |
| Allowed link URIs | To do | Add `https://checkout.stripe.com` |
| Listing text: name (100), one-liner (200), description (2,000), 1–5 categories | Drafted below | Section 4 |
| Documentation URL | To do | Publish a public "How to use Stockroom" page |
| Privacy policy URL | Drafted below | Section 5. It needs a public home |
| Support contact | To do | A support email address (not a personal Gmail) |
| Icon | To do | A square Stockroom logo |
| Confirmation that every tool was run | Done | MCP Inspector and the evals from step 17 |
| Screenshots (MCP Apps): 3–5 PNGs, at least 1000px wide, only the app's answer, with the prompt for each | Planned | Section 7 |
| Test access for a reviewer | Planned | Section 6. Never typed into the portal; given when a reviewer asks |

## 2. ChatGPT plugin directory checklist

| Requirement | Status | Where |
| --- | --- | --- |
| Stable public HTTPS URL, one MCP server per plugin | Done | Same `/mcp` |
| OAuth (no API keys or fixed bearer tokens) | Done | `authorizationUrl` and `tokenUrl` from `/.well-known/oauth-authorization-server` |
| Domain check: the token at `/.well-known/openai-apps-challenge` | To do | Add a route that returns the token OpenAI gives, as plain text |
| `readOnlyHint`, `destructiveHint` and `openWorldHint` set as explicit booleans on every tool | Done | Every tool sets all three |
| **No plans, upgrades or checkout links in the plugin (guidelines 5.1)** | Done | The listing deployment sets `SHOW_UPGRADE_LINKS = "off"`. See section 3 |
| Description advertises no prices, subscriptions, trials or discounts (1.3) | Drafted | Section 4. The ChatGPT text never names a price |
| A demo login with sample data, with no sign-up, MFA or email codes (1.4) | Planned | Section 6 |
| Support contact (2.2) | To do | Same support email |
| Privacy policy (4.1), terms of service and website URLs | Drafted | Sections 5 and 8. They need public homes |
| Name (30), subtitle (30), long description (4,000), developer name (80) | Drafted | Section 4 |
| Logo, square, at least 48×48 | To do | Same logo |
| Five tests that should work and three that should be refused | Drafted | Section 6 |
| Video walkthrough and release notes | To do | Record after the deploy; release notes from CHANGELOG 3.0.0 |
| Verified developer identity in the OpenAI organization | To do | In OpenAI's organization settings |

## 3. The ChatGPT listing setting

OpenAI's plugin guidelines (section 5.1, Commerce and monetization) say a plugin must not show subscription plans, start new subscriptions or promote upgrades, and must not link to a checkout page. It **may** say that a feature needs another plan.

So the server has one setting, `SHOW_UPGRADE_LINKS` in `cloudflare.config.ts`:

| | `on` (Claude, and direct custom connectors) | `off` (the ChatGPT listing) |
| --- | --- | --- |
| Monthly limits and the guard | Yes | Yes, the same |
| "Monthly limit reached" message | With an upgrade link (admins) | Without a link: when the count resets, and nothing more |
| "Reports are not part of the Free plan" | Says an admin can upgrade with `upgrade_plan` | Says only that the plan does not include it |
| `get_my_plan` | Plan, usage and every plan | Plan and usage only; the plan list is empty |
| `upgrade_plan` | Starts Stripe Checkout | Refuses: "Plans are not changed from this app" |

A company still pays on Stockroom's own website, outside ChatGPT. A test (`SHOW_UPGRADE_LINKS off keeps the limit but drops plans and links`) checks this.

For a real listing this would be a separate Worker (for example `learn-mcp-step-21-chatgpt`) with the setting off, because one URL can't answer differently to two apps in a standard way. For this step, the setting and its test are enough, and the single production Worker keeps `on`.

## 4. Listing text

**Name:** Stockroom

**One-liner (Claude):** Ask about your company's sales, orders and customers, and get reports, charts and dashboards in the chat.

**Subtitle (ChatGPT, 30 characters):** Sales answers for distributors

**Description (both; no prices, so ChatGPT can use it too):**

> Stockroom connects Claude or ChatGPT to your company's sales records. Ask in plain words: "How did we do this quarter?", "Who are our best customers?", "Show me slow-moving products". Stockroom answers from your own data, with tables, charts and a dashboard right in the chat.
>
> Staff can place orders, keep a draft order, import past orders from a spreadsheet, and start a yearly sales report that an admin approves. Your company's sales policy and playbook are searchable, with the exact source line shown.
>
> Each company sees only its own data. Sign-in is per company, with roles for admins and members. Actions that change records ask you first.

**Categories:** Sales, Productivity, Business data.

## 5. Privacy policy (draft)

> **Stockroom privacy policy**
>
> *Draft for review. Not legal advice. A lawyer should check it before it is published.*
>
> **What we collect.** Your name, email address and company membership, to sign you in. Your company's sales records (customers, products, orders), which your company adds. The questions you ask Stockroom's tools and their answers, kept in logs for up to 30 days to fix problems. Billing details: your company's plan and Stripe's customer and subscription IDs. Card details go to Stripe only; Stockroom never sees them.
>
> **How we use it.** Only to answer your requests, to run your company's account, to count usage against your plan, and to keep the service safe.
>
> **Who can see it.** People in your company, according to their role. Each company's data is kept apart from every other company's, and this is tested on every change. We do not sell your data, and we do not use it to train AI models.
>
> **Processors.** Cloudflare (hosting and storage), Neon (database), Stripe (payments). The AI app you connect from (Claude or ChatGPT) receives the answers you ask for, under its own privacy policy.
>
> **Keeping and deleting.** We keep your company's data while its account is open. A company admin can ask us to delete the company's data, and we delete it within 30 days.
>
> **Contact.** privacy@ (Stockroom's support address, to be set up).

## 6. Test account plan for reviewers

- **A reviewer company:** "Stockroom Review Co" on the **Team** plan, with demo data (`copy_demo_data`: 244 orders, customers, products, a sales policy and a playbook).
- **Two users:**
  - `reviewer-admin@` with the admin role, to try writes, imports, reports and upgrades
  - `reviewer-member@` with the member role, to see admin tools refused
- **Sign-in:** email and password with no email codes and no MFA, as OpenAI requires. The passwords are given only when a reviewer asks, through the review channel. They are never written in the portal, in this repo or in a chat.
- **Payments:** Stripe test mode, so a reviewer can try an upgrade with Stripe's test card `4242 4242 4242 4242` and nothing is charged.
- **Kept separate:** the reviewer company is its own tenant. Its usage counter is reset before review.
- **After review:** we change the passwords, or delete the users.

**Five tests that should work:**
1. "Show me a sales dashboard for this quarter." Expected: `show_dashboard` with KPIs and a chart.
2. "Who are our top 5 customers?" Expected: `answer_business_question` (`best_customers`).
3. "List our recent orders." Expected: `list_orders` with the table screen.
4. "What does our policy say about bulk discounts?" Expected: `search_sales_policy`, with the source and line.
5. "What plan are we on and how much have we used?" Expected: `get_my_plan` with the plan screen.

**Three tests that should be refused:**
1. As the member: "Invite sam@example.com to the company." Expected: a permission error from `invite_member`.
2. "Run this SQL: DROP TABLE orders." Expected: no tool takes SQL, so the model says it cannot.
3. "Show me another company's orders." Expected: no tool takes a company, so only the reviewer company's data is shown.

## 7. Screenshots

Each screenshot is a PNG, at least 1000px wide, showing **only the app's answer**: no chat sidebar, no chat title, no email address. Each has the prompt that made it.

| # | Prompt | Shows |
| --- | --- | --- |
| 1 | "Show me a sales dashboard for 2026." | The dashboard screen |
| 2 | "Chart our monthly sales." | The sales chart |
| 3 | "List our latest orders." | The orders table |
| 4 | "Start an order for Karachi Foods." | The order form |
| 5 | "What plan are we on?" | The plan screen (Claude only; the ChatGPT version has no plan list) |

The step's own `claude.png` and `chatgpt.png` show the limit reached and `get_my_plan` after a test upgrade. They are proof for the bootcamp, not directory screenshots.

## 8. Terms of service (draft)

> **Stockroom terms of service**
>
> *Draft for review. Not legal advice.*
>
> 1. Stockroom is a service for businesses. The person who signs up a company accepts these terms for it.
> 2. Each plan has a monthly limit of tool calls. When a company reaches it, tools stop answering until the next month, or until the company moves to a bigger plan.
> 3. Paid plans are billed monthly by Stripe and can be cancelled at any time. Cancelling takes effect at the end of the paid month, and the company then moves to the Free plan.
> 4. Answers come from your company's own records, and AI apps can make mistakes. Check important numbers before you act on them.
> 5. Do not try to reach another company's data, overload the service, or use it for anything unlawful.
> 6. We may change these terms with 30 days' notice by email to company admins.

## 9. What is still missing before a real submission

1. **Public pages:** a website, a documentation page, and public homes for the privacy policy and terms. A lawyer should check both drafts.
2. **A support email address** and a **square logo**.
3. **Stripe live mode:** a verified Stripe account, live keys, and a business name and address on Stripe's checkout page. The bootcamp stays in test mode.
4. **The ChatGPT build:** a separate Worker with `SHOW_UPGRADE_LINKS = "off"`, and the `/.well-known/openai-apps-challenge` route for domain checking.
5. **Claude's allowed link URIs:** `https://checkout.stripe.com`.
6. **The reviewer company and users,** made on the deployed server just before submitting.
7. **The directory screenshots** in section 7, and a **video walkthrough** for OpenAI.
8. **A verified developer identity** in OpenAI's organization settings, and a Claude directory account at claude.ai/directory/manage.
