# Step 09 notes

**Live server:** https://learn-mcp-step-09.shoaib76.workers.dev/mcp

The step 8 sales server, plus screens in the chat. When someone asks for a chart, a table or an order form, Claude or ChatGPT shows a real, clickable screen instead of only text.

## What I built

| Screen | Tool that opens it | What you can do |
| --- | --- | --- |
| Sales chart | `get_sales_summary` | Switch between month, product and customer, or show the numbers as a table |
| Orders table | `list_orders` | Open an order, or press **Show more** |
| Order form | `open_order_form` (new) | Check the order, change it, and press **Save order** |

- Each screen is a small React app in `widgets/`. `npm run build:widgets` packs each one into a single HTML file that loads nothing from the internet.
- The server gives the files out as `ui://stockroom/...` resources (`src/widgets.ts`).
- **One form makes one order.** Each form has its own key, and the database refuses the same key twice (`db/migrations/0010_order_request_key.sql`). A double click cannot save two orders.

## Words to know

- **Widget**: a small screen inside the chat.
- **Host**: the app that shows the widget (Claude or ChatGPT).
- **`ui://` resource**: the address of a widget's file on our server.
- **Text fallback**: a normal text answer, for apps that cannot show widgets.

## Claude and ChatGPT

The same code works in both. It uses only the standard MCP Apps library, and nothing made for one app only. Differences I saw:

- Claude shows the tool name and an "Unverified" label above the screen. ChatGPT shows the tool's title.
- The fonts and colours follow each app.
- The model's text under the form stays the same after saving, so it can still say "not saved yet". The screen itself shows the saved order.

## Tenant isolation

- The widget files are the same for every company, so they hold no company data.
- The data comes from tools, and every tool call checks the user's company and role again. The company comes only from the verified token.
- Tests prove that a company with no data sees empty screens, that a dedicated company's form reads its own database, and that an open screen stops working when its user is removed from the company.

## Test results

**Automated:** `npm test` passes **251 tests in 10 files**. The typecheck is clean.

**Live, on the deployed server** (8 December 2026):

| Test | John in Claude (shared database) | Shoaib in ChatGPT (dedicated database) |
| --- | --- | --- |
| Chart of sales by month | Shown: 244 orders, $23,100 | Shown: 244 orders, $23,100 |
| Order form, Basmati Rice 5kg for Karachi Foods | 4 units, saved as SO-0245, $55.00 | 2 units, saved as SO-0245, $27.50 |
| Newest orders in a table | 245 orders, SO-0245 is $55.00 | 245 orders, SO-0245 is $27.50 |

Both companies have the same sample data and each got its own SO-0245 with a different total, so the two databases stay separate. Screenshots: [claude.png](claude.png) and [chatgpt.png](chatgpt.png).

The chart's other views, **Show more** and opening an order were checked in a local test page. The live screenshots do not show them.

## Resources made for this step

| What | Name |
| --- | --- |
| Worker | `learn-mcp-step-09` |
| D1 (sign-in data and the tenant directory) | `learn-mcp-step-09-auth` |
| KV (settings cache) | binding `CACHE` |
| Neon branch | `step-09`, with `neondb` and `stockroom_enterprise` |
| Hyperdrive (caching off) | one for the shared database, one for the dedicated database |

## Review

Problems found in the code review, and fixed:

- A form opened again, or a lost connection, could save an order twice.
- Two customers with the same name looked the same in the form. It now shows the email.
- A product mentioned twice lost one of its quantities.
- The chart did not say when some rows were left out.

## Reflection

<!-- Write these three lines yourself, in your own words. -->
What I learned: ...
What was hard, and how I got past it: ...
What I will learn next on my own: ...
