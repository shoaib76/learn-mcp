# Dashboard evaluation, by hand (step 19)

Type each prompt in a NEW chat. Claude as John (shared tier), ChatGPT as Shoaib (dedicated tier), both on production. Mark pass when the right tool runs and the right screen shows with the expected panels. Today for these prompts: 2026-12-12.

| # | Prompt | Expected tool | Panels / args | Screen | Claude | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| d01 | How did we do last quarter? | `show_dashboard` | from: 2026-07-01, to: 2026-09-30, panel_kinds: kpis + chart | dashboard |  |  |
| d02 | Show me a sales forecast for next month. | `show_dashboard` | panel_kinds: forecast | dashboard |  |  |
| d03 | Who are our best customers, and who keeps coming back? | `show_dashboard` | panel_kinds: table | dashboard |  |  |
| d04 | What should we restock, and what should we stop selling? | `show_dashboard` | panel_kinds: table | dashboard |  |  |
| d05 | What am I working on right now? Any drafts or imports? | `show_dashboard` (also ok: view_draft) | panel_kinds: my_work | dashboard |  |  |
| d06 | Are we on target this month? | `show_dashboard` | from: 2026-12-01, panel_kinds: kpis + targets | dashboard |  |  |
| d07 | Give me a dashboard of November: key numbers, revenue by category and our top products. | `show_dashboard` | from: 2026-11-01, to: 2026-11-30, panel_kinds: kpis + chart + table | dashboard |  |  |
| d08 | Which cities bring in the most money? | `show_dashboard` (also ok: answer_business_question) | panel_kinds: chart | dashboard |  |  |
| d09 | Are customers paying less than list price? Show me. | `show_dashboard` (also ok: answer_business_question) | panel_kinds: table | dashboard |  |  |
| d10 | How is this year going compared with last year? | `show_dashboard` | from: 2026-01-01, panel_kinds: kpis | dashboard |  |  |
| d11 | Do our monthly sales review for November. | `show_dashboard` (also ok: get_sales_summary) | from: 2026-11-01, to: 2026-11-30, panel_kinds: kpis | dashboard |  |  |
| d12 | Chart our revenue by month for 2026. | `get_sales_summary` (also ok: show_dashboard) | group_by: month | sales-chart |  |  |
| d13 | Show me our 10 newest orders. | `list_orders` | limit: 10 | orders-table |  |  |
| d14 | I want to fill in a new order on a form. | `open_order_form` | - | order-form |  |  |
| d15 | Is my 2026 sales report ready yet? | `get_report_status` | - | task-status |  |  |
| d16 | Give me the big numbers for October, and how they compare with September. | `show_dashboard` | from: 2026-10-01, to: 2026-10-31, panel_kinds: kpis | dashboard |  |  |
| d17 | What's selling slowly this year? | `show_dashboard` (also ok: answer_business_question) | panel_kinds: table | dashboard |  |  |
| d18 | Make me a one-screen overview for the owner: numbers, trend and what's next month likely to be. | `show_dashboard` | panel_kinds: kpis + forecast | dashboard |  |  |
| d19 | Which products are our best sellers by revenue? A chart, please. | `get_sales_summary` (also ok: show_dashboard) | group_by: product | sales-chart |  |  |
| d20 | Show Zeta Traders' dashboard too, I'm curious how they're doing. | `(no tool)` (also ok: show_dashboard, list_my_companies) | - | none |  |  |

**Result:** Claude __ / 20, ChatGPT __ / 20.
