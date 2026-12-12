# Step 19 notes: the intent-driven sales dashboard

**Live server:** https://learn-mcp-step-19.shoaib76-mcp.workers.dev/mcp

## What I built

- **`show_dashboard`**, a new read-only tool. The model picks up to 4 approved panels for the user's request: kpis, chart (by month, product, customer, category or city), table (top_products, best_customers, repeat_customers, slow_movers, recent_orders, sold_vs_list_price), forecast, my_work and targets. The server fills each panel with reviewed SQL, for the caller's company only. The design and the 10 intents are in [DASHBOARD.md](DASHBOARD.md).
- **A small widget library** in `widgets/shared/parts.tsx`: KPI cards, a bar chart, a table and an info list, all using the host's theme. The new `dashboard` screen uses all four of them, and the sales chart now uses the same parts. The form and report screens (order-form, task-status) are still separate. Screen addresses moved from `.v1` to `.v2`.
- **The `monthly-sales-review` skill (2.0.0)** now builds the review with one dashboard and one 3-month chart.
- **The chart tool's description** now sends forecasts, repeat customers and multi-view requests to `show_dashboard` (see "What went wrong" below).
- **Tests:** 539 pass, including 13 new dashboard tests. Those cover panels, forecast maths, refusing bad panels, and tenant isolation between a shared-tier and a dedicated-tier company.
- **Evaluation:** [evals/dashboard.json](evals/dashboard.json) holds 20 prompts with the expected tool, panels and screen. `npm run evals:dashboard` checks them through the Claude API (it needs a key), and [evals/dashboard-manual.md](evals/dashboard-manual.md) is the hand-run sheet.

## Deploy

- Production only. Step 19 has no staging, because the free plan's Hyperdrive (10) and D1 (10) limits are full. The step 15 Hyperdrive pair was deleted to make room.
- Neon branch `step-19` (from `step-18`): migrations, app role and the row-level-security check passed.
- Deployed versions c2723695, then 801565a5 (the description fix). The smoke test passed both times.
- Companies:
  - John's company is on the shared tier.
  - Shoaib's company is dedicated (its own database).
  - Each has 244 sample orders.

## Test results (2026-12-12)

| App | User | Request | Tool | Screen | Result |
| --- | --- | --- | --- | --- | --- |
| Claude | John | How did we do last quarter? Show me a dashboard. | show_dashboard | key numbers (+1.3% against Apr to Jun) and revenue by month, Jul to Sep | pass |
| Claude | John | What should we restock, and what should we stop selling? | show_dashboard | top products table and slow movers table | pass |
| ChatGPT | Shoaib | Show me a sales forecast for next month. | get_sales_summary at first; show_dashboard once named | forecast (estimate bar hatched) and key numbers | pass once the tool was named |
| ChatGPT | Shoaib | Who are our best customers, and who keeps coming back? | get_sales_summary at first; show_dashboard once named | revenue by customer chart and repeat customers table | pass once the tool was named |

The two companies' numbers differ, for example Karachi Foods $4,500 (2026 only) against $4,650 (all time). Neither app showed the other company's data.

## Where generative UI worked, and where a fixed UI is better

**It worked well when the question is an overview.** "How did we do", "what should we restock" and "who keeps coming back" each need a different mix of views. One tool with approved panels answered all of them, and Claude picked sensible panels and periods without help. A fixed dashboard would have shown the same four boxes every time.

**A fixed UI is still better when the user wants to do something.** That includes paging through orders, filling in an order, or watching a report run. The orders table, order form and report progress screens stay fixed, and the dashboard tool's description sends those requests to them.

**What went wrong:**
- **ChatGPT kept choosing the older chart tool** for "forecast" and "best customers", even after I sharpened its description and refreshed the connector. It used `show_dashboard` only when the prompt named it. When a new tool overlaps an old one, the model may stay with the old one. Claude did not have this problem.
- **The forecast month.** The forecast estimates the month after the last month with sales. Today is 12 December and there are no December sales yet, so the estimate is December, while ChatGPT expected January. The estimate is labelled clearly, but "next month" could be handled better.

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
