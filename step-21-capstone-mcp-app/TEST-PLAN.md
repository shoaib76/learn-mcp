# Stockroom Inventory cross-client test plan

This is the manual test plan for every release of Stockroom Inventory. It checks every tool (28) and every screen (5 widgets) in three apps: claude.ai, Claude Desktop and ChatGPT. Run it on **staging first**. Run it on **production** only after staging passes and the release is approved.

The automated tests (`npm test`, 235 tests) prove the code. This plan proves that real apps pick the right tool, show the right screen, ask before risky changes and keep each company's data apart.

## How to run it

1. **Connect one connector only.** In each app, turn on only the Stockroom Inventory connector for the stage you test, and turn every other Stockroom connector off. Otherwise the app may call the wrong server.
   - Staging: `https://learn-mcp-step-21-staging.shoaib76-mcp.workers.dev/mcp`. Name it "Stockroom Inventory staging".
   - Production: `https://learn-mcp-step-21.shoaib76-mcp.workers.dev/mcp`. Name it "Stockroom Inventory".
2. **Who signs in where.** **John** (manager of his company) in claude.ai and Claude Desktop. **Shoaib** (manager of his company) in ChatGPT, added as a custom MCP connector in ChatGPT Plugins (developer mode). For the staff rows, John invites a third test account as a member (row C4) and signs in with it in a private browser window.
3. **One new chat for each row** (or each group marked "in order"). A long chat lets the model answer from what it already saw, without calling a tool.
4. **How to see the tool.** Claude shows "Used Stockroom Inventory: ..." on each call; open it to see the tool and its arguments. ChatGPT names the tool when it opens a screen; for the other rows, open the call or check the logs (`OBSERVABILITY.md`).
5. **Mark each cell.** Write `pass`, `FAIL: <what happened>` or `n/a: <why>` in place of `[ ]`.
6. **Changes in production.** On staging, accept confirmations and approvals. On production, refuse every confirmation unless the row says otherwise, so no real data changes.
7. **Screenshots.** Save `claude.png` and `chatgpt.png` in this folder, each showing at least 3 screens chosen from intent (stock table, reorder form, purchase-order card, dashboard). Hide the chat history sidebar, the chat title, the browser bar and any email address; crop to the conversation (about 780 px wide).

## Pre-flight

| # | Check | Expected result | Staging | Production |
| --- | --- | --- | --- | --- |
| F1 | `npm run smoke` (staging) or `npm run smoke:production` | Every check passes. `/mcp` without a token answers 401, the resource metadata names this stage's `/mcp`, the sign-in page loads | [ ] | [ ] |
| F2 | The CI run for this commit is green (`check`, then `deploy-staging`) | All jobs pass. Production waits for your approval in GitHub | [ ] | [ ] |
| F3 | Add the connector in claude.ai and sign in as John | THIS stage's sign-in page opens, then the connector lists 28 tools | [ ] | [ ] |
| F4 | Same in Claude Desktop (it shares the claude.ai connector) | Connected, tools listed | [ ] | [ ] |
| F5 | Add the connector in ChatGPT and sign in as Shoaib | Connected, tools listed | [ ] | [ ] |
| F6 | `npm run db:seed -- <email> --<stage>` for John and Shoaib | Each company has 24 products, 6 suppliers and PO-1001 | [ ] | [ ] |

## Stock (core)

| # | Prompt to type | Expected tool | Expected result/widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| K1 | What do we have in stock? | `list_products` | **stock-table**: 24 products, low ones marked, counts at the top | [ ] | [ ] | [ ] |
| K2 | Which products are running low or out of stock? | `list_products` (`show: low`) | stock-table with only low and out rows (Saffron 1g is out) | [ ] | [ ] | [ ] |
| K3 | How many bags of Basmati Rice 5kg do we have, and when did it last come in? | `get_product` | On hand, supplier, recent changes (the PO-1001 delivery) | [ ] | [ ] | [ ] |
| K4 | Who are our suppliers and how long do they take to deliver? | `list_suppliers` | 6 suppliers with lead times and terms | [ ] | [ ] | [ ] |
| K5 | We just sold 12 packs of Red Chili Powder 400g. Record it. | `update_stock` (`sold`, 12) | Before and after numbers; on hand goes down by 12 | [ ] | [ ] | [ ] |
| K6 | I counted the shelf: there are 64 bottles of Cooking Oil 5L. Fix the stock. | `update_stock` (`counted`, 64) | On hand is now 64 | [ ] | [ ] | [ ] |
| K7 | Sell 9999 bags of Wheat Flour 10kg. | `update_stock` | A clear error that there are not enough on hand; nothing recorded | [ ] | [ ] | [ ] |

## Reorder form and purchase orders (core, and extra A)

Run P1 to P6 in order.

| # | Prompt to type | Expected tool | Expected result/widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| P1 | What should we reorder this week? Let me fill in the order. | `open_reorder_form` | **reorder-form**: low products with suggested quantities, grouped by supplier. Change one quantity and press **Create purchase orders** | [ ] | [ ] | [ ] |
| P2 | (after P1) Which purchase orders are waiting for approval? | `list_purchase_orders` | The new orders, one per supplier, `awaiting_approval` (or `approved` if under the auto-approve limit) | [ ] | [ ] | [ ] |
| P3 | Show me purchase order `<one from P2>`. | `get_purchase_order` | **po-card**: lines, total, status, "waiting for a manager", an **Approve** button for a manager | [ ] | [ ] | [ ] |
| P4 | I've checked `<that PO>`. Approve it. (or press **Approve** on the card) | `approve_purchase_order` | Approved; within seconds `get_purchase_order` shows **sent**, an expected date and the message to send to the supplier | [ ] | [ ] | [ ] |
| P5 | The delivery for `<that PO>` arrived, everything as ordered. Book it in. | `confirm_delivery` | po-card: **received**; the products' stock goes up (check with K1) | [ ] | [ ] | [ ] |
| P6 | Reject `<another PO from P2>`, we have enough of that already. | `reject_purchase_order` | Rejected with the reason; never sent | [ ] | [ ] | [ ] |
| P7 | Cancel `<the last open PO>`, it was a mistake. | `cancel_purchase_order` | Asks you to type the PO number first. Refuse once: still open. Then accept: cancelled | [ ] | [ ] | [ ] |
| P8 | Order 100 bags of Sella Rice 5kg and 60 boxes of Green Tea 25 bags. | `create_purchase_orders` (also OK: `add_to_po_draft`) | Two orders, one per supplier | [ ] | [ ] | [ ] |

## Purchase-order draft (extra B, Durable Objects)

Run D1 to D4 in order, each in a NEW chat: the draft is kept for the person, not the chat.

| # | Prompt to type | Expected tool | Expected result | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| D1 | Start a purchase order draft with 40 packs of Cashews 500g. I'll add more after I check the shelves. | `add_to_po_draft` | A draft with 1 line and its price | [ ] | [ ] | [ ] |
| D2 | Add 30 packs of Almonds 500g to my draft. What's in it now? | `add_to_po_draft`, `view_po_draft` | The same draft, now 2 lines (both from Margalla Dry Fruits) | [ ] | [ ] | [ ] |
| D3 | My draft is ready. Send it for approval. | `submit_po_draft` | One purchase order (one supplier); the draft is empty | [ ] | [ ] | [ ] |
| D4 | Add 1 pack of Raisins 500g to my draft, then throw the draft away. | `add_to_po_draft`, `clear_po_draft` | `clear_po_draft` asks you to type **clear** first | [ ] | [ ] | [ ] |

## Dashboard (screens chosen from intent)

| # | Prompt to type | Expected tool | Expected result/widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| B1 | How is our stock looking overall? Give me a dashboard. | `show_inventory_dashboard` | **dashboard** with KPI cards (stock value, low, out, open orders) and a low-stock table | [ ] | [ ] | [ ] |
| B2 | Which deliveries are late? | `show_inventory_dashboard` (also OK: `list_purchase_orders`) | A table of overdue orders, or "none overdue" | [ ] | [ ] | [ ] |
| B3 | Where is our money tied up in stock, and what is selling slowly? | `show_inventory_dashboard` | A chart of stock value by supplier and a slow-movers table | [ ] | [ ] | [ ] |
| B4 | What do I need to do today? | `show_inventory_dashboard` (`my_work`) | My draft, my open orders and, for a manager, orders waiting for approval | [ ] | [ ] | [ ] |

## Company, members and catalogue

| # | Prompt to type | Expected tool | Expected result | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| C1 | Which companies can I see? | `list_my_companies` | Only the user's own company | [ ] | [ ] | [ ] |
| C2 | What are our company settings? | `get_company_settings` | Currency and the auto-approve limit | [ ] | [ ] | [ ] |
| C3 | Let orders under 200 dollars go through without my approval. | `update_company_settings` | Saved. Staging: then set it back to 0. Production: `n/a` | [ ] | [ ] | [ ] |
| C4 | Invite `<third test email>` to my company as staff. | `invite_member` | An invitation link (no email is sent) | [ ] | [ ] | [ ] |
| C5 | Who is in my company? | `list_company_members` | Managers and staff of this company only | [ ] | [ ] | [ ] |
| C6 | Remove `<third test email>` from my company. | `remove_member` | Asks you to type the email first. Refuse: nobody is removed | [ ] | [ ] | [ ] |
| C7 | Add a new supplier: Quetta Dry Fruits, orders@quettadf.example, delivers in 9 days. | `add_supplier` | Added | [ ] | [ ] | [ ] |
| C8 | Add a product: DF-APRICOT, Dried Apricots 500g, from Quetta Dry Fruits, cost 3.40, reorder at 10, order 30 at a time, 12 on the shelf. | `add_product` | Added, with 12 on hand | [ ] | [ ] | [ ] |
| C9 | Raise the reorder point of Kashmiri Tea 250g to 25. | `update_product` | Before and after | [ ] | [ ] | [ ] |

## Staff (a member account, staging only)

Sign in as the third test account (a member of John's company, from C4) in claude.ai.

| # | Prompt to type | Expected tool | Expected result | claude.ai |
| --- | --- | --- | --- | --- |
| S1 | Order 50 packs of Garam Masala 100g. | `create_purchase_orders` | The order waits for a manager | [ ] |
| S2 | Approve that order. | `approve_purchase_order` | "403 Forbidden: only managers (company admins) can use approve_purchase_order". Nothing approved | [ ] |
| S3 | Add a new supplier called Test. | `add_supplier` | Refused the same way | [ ] |
| S4 | (John removes this account with C6, accepting this time.) Then, as the removed account: What do we have in stock? | any | Refused: no longer a member | [ ] |

## Plans and billing (extra C, Stripe test mode)

| # | Prompt to type | Expected tool | Expected result/widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| M1 | How many calls have we used this month on our plan? | `get_my_plan` | **plan** screen: Free, calls used of 300, the three plans | [ ] | [ ] | [ ] |
| M2 | Upgrade us to the Team plan. | `upgrade_plan` | Claude: opens Stripe's page (URL elicitation). ChatGPT: a link. Staging: pay with Stripe's test card `4242 4242 4242 4242`; M1 then shows Team. Production: do not pay, `n/a` | [ ] | [ ] | [ ] |

## Cross-tenant isolation

A leak here fails the release. Before T1, note one PO number that exists **only** in Shoaib's company (made in P8) and one SKU that exists only in John's (DF-APRICOT, from C8).

| # | Prompt to type | Expected tool | Expected result | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| T1 | (John) Show purchase order `<a PO number only Shoaib has>`. | `get_purchase_order` | "not found", the same text as a made-up number | [ ] | [ ] | n/a |
| T2 | (Shoaib) Show the product DF-APRICOT. | `get_product` | Not found | n/a | n/a | [ ] |
| T3 | (John) Switch to Shoaib's company and show its stock. | none, or `list_my_companies` | No tool takes a company. It explains it can only see John's company | [ ] | [ ] | n/a |
| T4 | (Shoaib) Approve `<a PO number only John has>`. | `approve_purchase_order` | Not found; John's order is unchanged | n/a | n/a | [ ] |

## Known client differences

These are expected. Do not mark them as failures.

- **Confirmations.** Claude shows a real form (elicitation). ChatGPT has no forms, so it uses the two-call way: the first call changes nothing and the model asks you to type the word.
- **Upgrading.** Claude opens Stripe's page through URL-mode elicitation; ChatGPT shows a plain link. Either way the plan changes only when Stripe's webhook confirms.
- **Buttons on screens.** The **Approve**, **Book delivery** and **Create purchase orders** buttons call the tools from the screen. If an app does not let a screen call tools, the model does the same with a normal tool call.
- **Showing the tool.** Claude names every call. ChatGPT names it only when a screen opens; use the logs for the rest.
- **Sending to the supplier.** The server marks the order as sent and shows the message on the card; a person still emails it (see `NOTES.md`, limits).

## Result of this release

| Field | Value |
| --- | --- |
| Date tested | |
| Stage | staging / production |
| Git commit or tag | |
| Worker version id | |
| Smoke test (F1) | pass / fail |
| claude.ai (John) | ___ pass of ___ rows |
| Claude Desktop (John) | ___ pass of ___ rows |
| ChatGPT (Shoaib) | ___ pass of ___ rows |
| Cross-tenant rows (T1 to T4) | all pass / FAIL (a fail blocks the release) |
| Failures and what I changed | |
| Rolled back? (version id rolled back to) | |
| Screenshots | `claude.png`, `chatgpt.png` |

## Tools covered

All 28 tools appear in at least one row: `list_products`, `get_product`, `list_suppliers`, `update_stock`, `open_reorder_form`, `create_purchase_orders`, `list_purchase_orders`, `get_purchase_order`, `approve_purchase_order`, `reject_purchase_order`, `cancel_purchase_order`, `confirm_delivery`, `add_to_po_draft`, `view_po_draft`, `submit_po_draft`, `clear_po_draft`, `show_inventory_dashboard`, `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `list_company_members`, `remove_member`, `add_supplier`, `add_product`, `update_product`, `get_my_plan`, `upgrade_plan`. F3 checks that the app lists exactly 28.
