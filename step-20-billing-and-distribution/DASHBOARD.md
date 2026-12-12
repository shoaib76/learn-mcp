# The intent-driven sales dashboard (step 19)

A manager asks in plain words, for example "how did we do last quarter?", and gets the right screen. There are no menus. The model reads the request and chooses the screen. The server fills that screen with the caller's company data and keeps it safe.

## How it works

```
user's words ──> the model ──> show_dashboard { title, from, to, panels: [up to 4 approved panels] }
                                      │
                                      ├─ kpis, chart, table, forecast ─> Neon (reviewed SQL, the caller's company, row-level security)
                                      ├─ targets ──────────────────────> Neon (the company playbook, step 10)
                                      └─ my_work ──────────────────────> the user's draft (Durable Object, step 11),
                                                                          newest import (queue, step 12), newest report (Workflow, step 13)
                                      │
                                      v
                     ui://stockroom/dashboard.v3.html (v3 from step 20) draws the panels with the widget library
```

This is the **approved parts** kind of screen from book lesson 20.10. The model picks parts from a fixed list. It never writes the page or a query.

- **Why not let the model write HTML?** That would be an "open" screen. It is hard to keep safe and hard to test, and every host would draw it differently.
- **Why not one fixed dashboard?** A fixed dashboard answers one question well and every other question badly.

The widgets are the same file for every company. Data reaches a screen only as a tool result, and every tool result has already been checked against the caller's company.

## The widget library

Each part takes plain data and draws text with React, so a name like `<script>` typed into a customer record shows as text (book lesson 20.7). All of them use the host's colours and fonts.

| Part | File | Used by |
| --- | --- | --- |
| KPI cards | `widgets/shared/parts.tsx` (`KpiCards`) | dashboard (kpis), sales chart |
| Bar chart | `widgets/shared/parts.tsx` (`BarChart`) | dashboard (chart, forecast), sales chart |
| Table | `widgets/shared/parts.tsx` (`DataTable`) | dashboard (table), sales chart ("Show as table") |
| Info list | `widgets/shared/parts.tsx` (`InfoList`) | dashboard (my_work, targets) |
| Form | `widgets/order-form.tsx` | open_order_form |
| Report | `widgets/task-status.tsx` | get_report_status |

The screens are: `dashboard` (new), `sales-chart`, `orders-table`, `order-form` and `task-status`. Their addresses moved from `.v1` to `.v2`, so the apps fetch the new files.

## Ten intents, and what each one needs

| # | The user says | Tool | Panels or arguments | Screen | Skill |
| --- | --- | --- | --- | --- | --- |
| 1 | How did we do last quarter? | `show_dashboard` | kpis + chart by month, from and to = the quarter | dashboard | |
| 2 | Show me a sales forecast. | `show_dashboard` | forecast + kpis | dashboard | |
| 3 | Who are our best customers, and who comes back? | `show_dashboard` | chart by customer + table of repeat_customers | dashboard | |
| 4 | What should we restock, and what should we drop? | `show_dashboard` | table of top_products + table of slow_movers | dashboard | |
| 5 | What am I working on? | `show_dashboard` | my_work | dashboard | |
| 6 | Are we on target this month? | `show_dashboard` | kpis + targets, this month | dashboard | `company-playbook` for sign-off |
| 7 | Do our monthly sales review. | `show_dashboard`, then `get_sales_summary` | kpis + top_products + best_customers + targets; then a 3-month chart | dashboard, sales chart | `monthly-sales-review` (v2) |
| 8 | Show me our 10 newest orders. | `list_orders` | limit 10 | orders table | |
| 9 | I want to fill in a new order. | `open_order_form` | | order form | |
| 10 | Is my 2026 report ready? | `get_report_status` | | report progress | |

The last three are the fixed screens from steps 9 and 13. A fixed screen is still the best one there, because the user wants to *do* something (page, fill in, wait). They do not want an overview.

## Safety (governance)

- **The company comes from the token only.** `show_dashboard` takes no company or user, and `test/dashboard.test.ts` checks that a shared-tier company and a dedicated-tier company never see each other's rows.
- **Read-only.** The `readOnlyHint` annotation is set, and every database call runs in a read-only transaction. The guard marks the tool "read", so members may use it.
- **Fixed parts only.** At most 4 panels, each from a fixed list. An unknown kind (for example `html`) is refused before anything runs.
- **One failing part does not break the screen.** That panel says it could not load, and the others still show.
- **The forecast is labelled.** It is a plain average of the last 3 months. It is marked "ESTIMATE" in the data, on the bar and in the text.

## Evaluation

- `evals/dashboard.json`: 20 realistic prompts, each with the expected tool, panels and screen.
- `npm run evals:dashboard`: checks the model's choices through the Claude API. It needs a key with credits.
- `evals/dashboard-manual.md`: the same prompts, typed by hand in Claude and ChatGPT.
