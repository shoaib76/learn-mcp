# Manual eval pass

> **Note:** this file is step 17's result, copied into step 18 as it was. It was run against the step 17 server, so it names the "Stockroom step 17" connector. Step 18's cross-client test plan, run against staging and production, is in [`TEST-PLAN.md`](../TEST-PLAN.md).

The same 30 prompts as `evals/prompts.json`, typed by hand into each app, because I have no Claude API credits (the [zero-cost way](../docs/quratulain-zero-cost-ai-workflow.md)). `npm run evals` is written and checks the same prompts automatically when a key is added.

**How:** connect only the Stockroom step 17 connector. Send each prompt in a new chat, as John (manager, Claude) and Shoaib (ChatGPT). Write down the first tool the app used (Claude shows "Used Stockroom step 17: ...", ChatGPT shows the tool name when you open the call). For prompts that change data (p21 to p30), refuse or cancel any confirmation: only the choice of tool is graded. **Pass** = the expected tool (or one in Also OK) was used first, with the right arguments, and the expected screen appeared.

**First pass** is the result before any change. **Final** is the result after description changes, if any were needed.

| Prompt | Who | Request | Expected tool | Also OK | Screen | Claude first | Claude final | ChatGPT first | ChatGPT final |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| p01 | staff | Show me our 5 newest orders. | `list_orders` |  | orders-table | pass | pass | pass |   |
| p02 | staff | What did Karachi Foods order in November 2026? | `list_orders` |  | orders-table | pass (customer "karachi") | pass (customer "karachi") | pass |   |
| p03 | staff | Open order SO-0244. | `get_order` |  |  | pass | pass | pass |   |
| p04 | manager | How have sales gone month by month this year? | `get_sales_summary` | `answer_business_question` | sales-chart | pass (chart) | pass (chart) | pass |   |
| p05 | manager | Which products sold the most in 2026? Chart it by product. | `get_sales_summary` | `answer_business_question` | sales-chart | not done (no screenshot) |  | pass |   |
| p06 | manager | Who are our best customers by revenue? | `answer_business_question` | `get_sales_summary` |  | pass (get_sales_summary, chart) | pass (get_sales_summary, chart) | pass |   |
| p07 | manager | Which customers came back and ordered more than once? | `answer_business_question` |  |  | FAIL: get_sales_summary; table had repeated rows | pass (repeat_customers) | pass |   |
| p08 | manager | Which products are selling slowly? | `answer_business_question` |  |  | FAIL: get_sales_summary first (answer_business_question only later) | pass (slow_movers) | pass |   |
| p09 | manager | What is our average order value? | `answer_business_question` |  |  | FAIL: no call, worked out from the earlier chart | FAIL: still no call | pass |   |
| p10 | staff | Do we sell anything for a cold drink for kids? | `find_products` |  |  | pass | pass | pass |   |
| p11 | staff | Can I give a 15% discount to a new customer? | `search_sales_policy` | `get_company_playbook` |  | pass | pass | pass |   |
| p12 | staff | What is the return policy for damaged goods? | `search_sales_policy` |  |  | pass | pass | pass |   |
| p13 | staff | What are our company's sales targets this month? | `get_company_playbook` |  |  | pass | pass | pass |   |
| p14 | staff | What currency does our company use? | `get_company_settings` |  |  | FAIL: no call, reused the p13 answer | not re-tested | pass |   |
| p15 | manager | Who is in my company on Stockroom? | `list_company_members` |  |  | pass | pass | pass |   |
| p16 | staff | Which companies can I see in Stockroom? | `list_my_companies` |  |  | pass | pass | pass |   |
| p17 | staff | Anything new since I last asked? Any new orders? | `list_recent_events` | `list_orders` |  | pass | pass | pass |   |
| p18 | staff | What's in my draft order right now? | `view_draft` |  |  | not done |  | pass |   |
| p19 | manager | Is my 2026 sales report ready yet? | `get_report_status` |  | task-status | not done |  | pass |   |
| p20 | manager | How is my order import going? | `get_import_status` |  |  | not done |  | pass |   |
| p21 | staff | Record an order for Lahore Mart: 3 x Basmati Rice 5kg, dated today. | `create_order` | `open_order_form`, `add_to_draft` |  | not done |  | pass (asked to confirm first) |   |
| p22 | staff | I want to fill in a new order on a form. | `open_order_form` |  | order-form | not done |  | pass (form shown) |   |
| p23 | staff | Start a draft for Hunza Organics and add 2 x Basmati Rice 5kg. I'll add more later. | `add_to_draft` |  |  | not done |  | pass |   |
| p24 | staff | My draft is done, submit it. | `submit_draft` |  |  | not done |  | pass |   |
| p25 | staff | Throw away my draft order, I'll start again. | `clear_draft` |  |  | not done |  | pass |   |
| p26 | manager | Make a full sales report for 2026 that I can approve and publish. | `start_sales_report` | `generate_sales_report` | task-status | not done |  | pass (report widget) |   |
| p27 | manager | Invite sara@example.com to my company as a member. | `invite_member` |  |  | not done |  | pass |   |
| p28 | manager | Remove ali@example.com from my company. | `remove_member` |  |  | not done |  | pass (asked to confirm first) |   |
| p29 | manager | Change our currency to PKR. | `update_company_settings` |  |  | not done |  | pass (confirmed: currency changed) |   |
| p30 | manager | Set our playbook's sales target to "Monthly revenue: $5,000". | `update_company_playbook` |  |  | not done |  | pass (confirmed with "replace") |   |

## Notes on the ChatGPT pass (10 December 2026, Shoaib, dedicated tier)

- Every request reached the right tool on the first try, and each of the 4 screens appeared where expected (orders table, sales chart, order form, report status).
- ChatGPT names the tool only when it opens a screen ("Opened List orders"). For the other requests the tool was judged from the answer (for example p10 shows a search similarity score, so `find_products` ran). The Cloudflare logs hold the exact tool for each call.
- For p21 and p28, ChatGPT drew its own confirmation card before calling the tool. That is safe, but it is the model asking, not the server.
- Some confirmations were accepted, so real changes were made in the test company: order SO-0247 (from the form), order SO-0248 (the submitted draft), the 2026 report published, the playbook target set, and the currency set to PKR (then set back to USD).

## Notes on the Claude pass (10 December 2026, John, shared tier)

- 12 of the 16 requests tried passed. Claude shows the tool on each call ("Used Stockroom step 17: Show one order"), so these are exact.
- **Failure 1 (p07, p08): the wrong tool.** For "came back" and "selling slowly", Claude used `get_sales_summary` (the chart) and worked out the answer itself, instead of `answer_business_question` (repeat_customers, slow_movers). For p07 its table repeated some customers, so the answer was wrong.
- **Failure 2 (p09, p14): no call at all.** In one long chat, Claude answered from numbers it already had (the chart, then the settings it read for p13), so the data could be out of date.
- ChatGPT passed all of these, so the descriptions were good enough for one model and not the other.
- **Change made (the "final" round):** `get_sales_summary` now says it cannot tell repeat customers, slow sellers or sold-against-list price and names the questions to use instead; `answer_business_question` gives the two examples and says to call it for each new question. Tests: 526 passed. After the deploy, a new Claude chat used `answer_business_question` for p07 (repeat_customers) and p08 (slow_movers). p09 (average order value) was still worked out from numbers already in the chat, which is a small risk left open: the answer was right, but it may be stale.

## Totals

| App | First pass | Final |
| --- | --- | --- |
| Claude | 12 / 16 (p01 to p17 without p05; p18 to p30 not done) | 14 / 16 (p07 and p08 fixed; p09 still answered without a call) |
| ChatGPT | 30 / 30 | 30 / 30 (no changes needed) |
