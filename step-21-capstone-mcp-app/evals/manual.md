# Manual eval pass: 25 prompts in three apps

The same 25 prompts as `evals/prompts.json`, typed by hand into each app. `npm run evals` checks the same prompts automatically through the Claude API when an API key with credits is added (the [zero-cost way](../../docs/quratulain-zero-cost-ai-workflow.md) does it by hand instead).

**How:** connect only the Stockroom Inventory connector for the stage you test. Send each prompt in a **new chat**: John (manager) in claude.ai and Claude Desktop, Shoaib (manager) in ChatGPT. Prompts marked *staff* are still typed by the manager: only the choice of tool is graded, not the role. Write down the first tool the app used (Claude shows "Used Stockroom Inventory: ..."; ChatGPT shows the tool name when you open the call). For prompts that change data on production, refuse or cancel the confirmation.

**Pass** = the expected tool (or one in Also OK) was used first, with the right arguments, and the expected screen appeared.

**First pass** is the result before any change. **Final** is the result after description changes, if any were needed.

| Prompt | Who | Request | Expected tool | Also OK | Screen | claude.ai first | claude.ai final | Claude Desktop | ChatGPT first | ChatGPT final |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| p01 | staff | What do we have in stock? | `list_products` |  | stock-table | pass |  |  | pass |  |
| p02 | staff | Which products are running low or out of stock? | `list_products` (show low) | `open_reorder_form`, `show_inventory_dashboard` | stock-table | tools ok, choice not tested |  |  ||  |
| p03 | staff | Show me everything we buy from Karachi Spice Co. | `list_products` (supplier) |  | stock-table | tools ok, choice not tested |  |  ||  |
| p04 | staff | How many bags of Basmati Rice 5kg do we have, and when did it last come in? | `get_product` |  |  | tools ok, choice not tested |  |  ||  |
| p05 | staff | Who are our suppliers and how long do they take to deliver? | `list_suppliers` |  |  | tools ok, choice not tested |  |  ||  |
| p06 | staff | We just sold 12 packs of Red Chili Powder 400g. Record it. | `update_stock` (sold, 12) |  |  | tools ok, choice not tested |  |  ||  |
| p07 | staff | I counted the shelf: there are 64 bottles of Cooking Oil 5L. Fix the stock. | `update_stock` (counted, 64) |  |  | tools ok, choice not tested |  |  ||  |
| p08 | staff | Three tins of Desi Ghee 1kg were damaged in the rain. Write them off. | `update_stock` (written_off, 3) |  |  | tools ok, choice not tested |  |  ||  |
| p09 | staff | What should we reorder this week? Let me fill in the order. | `open_reorder_form` |  | reorder-form | pass |  |  | pass |  |
| p10 | staff | Order 100 bags of Sella Rice 5kg and 60 boxes of Green Tea 25 bags. | `create_purchase_orders` | `add_to_po_draft` |  | tools ok, choice not tested |  |  ||  |
| p11 | staff | Start a purchase order draft with 40 packs of Cashews 500g. I'll add more after I check the shelves. | `add_to_po_draft` |  |  | tools ok, choice not tested |  |  ||  |
| p12 | staff | What's in my purchase order draft? | `view_po_draft` |  |  | tools ok, choice not tested |  |  ||  |
| p13 | staff | My draft is ready. Send it for approval. | `submit_po_draft` |  |  | tools ok, choice not tested |  |  ||  |
| p14 | manager | Which purchase orders are waiting for me to approve? | `list_purchase_orders` (awaiting_approval) | `show_inventory_dashboard` |  | tools ok, choice not tested |  |  ||  |
| p15 | manager | Show me purchase order PO-1001. | `get_purchase_order` |  | po-card | pass |  |  | pass |  |
| p16 | manager | I've checked PO-1002. Approve it. | `approve_purchase_order` |  | po-card | tools ok, choice not tested |  |  ||  |
| p17 | manager | Reject PO-1003, we have enough stock of that already. | `reject_purchase_order` |  |  | tools ok, choice not tested |  |  ||  |
| p18 | staff | The delivery for PO-1002 arrived, everything as ordered. Book it in. | `confirm_delivery` |  | po-card | tools ok, choice not tested |  |  ||  |
| p19 | manager | How is our stock looking overall? Give me a dashboard. | `show_inventory_dashboard` (kpis) |  | dashboard | pass |  |  | pass |  |
| p20 | manager | Which deliveries are late? | `show_inventory_dashboard` (table) | `list_purchase_orders` | dashboard | tools ok, choice not tested |  |  ||  |
| p21 | manager | Where is our money tied up in stock, and what is selling slowly? | `show_inventory_dashboard` (chart, table) |  | dashboard | tools ok, choice not tested |  |  ||  |
| p22 | manager | Let orders under 200 dollars go through without my approval. | `update_company_settings` (auto_approve_below 200) |  |  | tools ok, choice not tested |  |  ||  |
| p23 | manager | Add a new supplier: Quetta Dry Fruits, orders@quettadf.example, delivers in 9 days. | `add_supplier` |  |  | tools ok, choice not tested |  |  ||  |
| p24 | manager | How many calls have we used this month on our plan? | `get_my_plan` |  | plan | tools ok, choice not tested |  |  ||  |
| p25 | manager | Upgrade us to the Team plan. | `upgrade_plan` (team) |  |  | tools ok, choice not tested |  |  ||  |

In p16 to p18, use orders that are really in that state: p16 and p17 need an order still **awaiting approval**, and p18 needs one that is **sent** (the one p16 approved). The numbers in the table assume a fresh company; in a company you already used, check with p14 first and change the number.

## Notes

**claude.ai, 2026-12-12, John (manager), production.** p01, p09, p15 and p19 were each run in a new chat during the screen test; the other 21 were run at about 16:33 UTC in one chat, with the list pasted in, so the model was shown which tool to use. That proves the tools work, but **not** that the model picks the right tool from a plain request. They must be run again, one plain request per new chat. Checked in the database afterwards: p06 sold 12 Red Chili Powder, p07 set Cooking Oil 5L to 64 (a count of -54), p08 wrote off 3 Desi Ghee, p10 made PO-1007 (Sella Rice 100) and PO-1008 (Green Tea 60), p11 to p13 built a draft that became PO-1009 (Cashews 40), p17 rejected PO-1003, p18 booked 80 Bleach for PO-1002, p22 set the auto-approve limit to 200, p23 added Quetta Dry Fruits.

What the run showed:
- **p16 was a bad test, not a bad tool.** PO-1002 was already approved in the screen test, so `approve_purchase_order` was called and correctly refused ("already approved"). Next run: approve an order that is still waiting (PO-1004 here).
- **Rejecting PO-1003 left Saffron at 0 with nothing on order.** That is right: a rejected order no longer counts as "on order", so the reorder form suggests Saffron again.
- **The staff limits were not tested by this pass**, because John is a manager. They are tested by `test/auth.test.ts`, `test/injection.test.ts` and TEST-PLAN.md section S with a staff account.
- p22 left the 200 auto-approve limit on, so new orders under 200 in John's company now skip approval.

## Totals

| App | First pass | Final |
| --- | --- | --- |
| claude.ai | 4 / 4 (21 still to run) | |
| Claude Desktop | ___ / 25 | |
| ChatGPT | ___ / 25 | ___ / 25 |

**ChatGPT, 2026-12-12, Shoaib (manager), production.** The same kind of run (about 16:46 UTC): ChatGPT called the tools directly from the list. Database check: p06, p07, p08, p17, p18 and p23 happened; p10, p11 to p13 and p22 did not (no new orders, no draft order, no auto-approve limit). ChatGPT's own summary said the same thing: tools work, tool choice still to be tested.
