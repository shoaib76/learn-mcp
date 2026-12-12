# Step 18 cross-client test plan

This is the manual test plan for every release of the step 18 server. It checks every tool (31) and every screen (4 widgets) in three apps: claude.ai, Claude Desktop and ChatGPT. Run it on **staging first**. Run it on **production** only after staging passes and the release is approved.

The automated tests (`npm test`) prove the code. This plan proves that real apps pick the right tool, show the right screen and keep each company's data apart.

## How to run it

1. **Connect one connector only.** In each app, turn on only the Stockroom connector for the stage you test, and turn every other Stockroom connector off (step 17 included). Otherwise the app may call the wrong server.
   - Staging: `https://learn-mcp-step-20-staging.<your-subdomain>.workers.dev/mcp`. Name it "Stockroom step 18 staging".
   - Production: `https://learn-mcp-step-20.<your-subdomain>.workers.dev/mcp`. Name it "Stockroom step 18".
2. **Who signs in where.** Use **John** (shared-tier company, admin) in claude.ai and Claude Desktop. Use **Shoaib** (dedicated-tier company, admin) in ChatGPT, added as a custom MCP connector in ChatGPT Plugins (developer mode).
3. **One new chat for each row.** A long chat lets the model answer from what it already saw, without calling a tool (step 17 found this with p09 and p14). In claude.ai, use a new ordinary chat, not a project thread, so Tasks can work.
4. **How to see the tool.** Claude shows "Used Stockroom step 18: ..." on each call. Open it to see the tool name and arguments. ChatGPT names the tool when it opens a screen. For the other rows, open the call or check the logs (Cloudflare dashboard, Workers, the Worker, Observability).
5. **Mark each cell.** Write `pass`, `FAIL: <what happened>` or `n/a: <why>` in place of `[ ]`.
6. **Changes in production.** On staging, you may accept confirmations. On production, refuse or cancel every confirmation unless the row says otherwise, so no real data changes. Only the tool choice and the confirmation step are tested there.
7. **Screenshots.** Save one clear screenshot per app in this folder as `claude.png` and `chatgpt.png` (a screen and a confirmation are good choices). Hide the chat history sidebar and any chat titles before you take them.

## Pre-flight

Do these before any row below. If one fails, stop and fix it first.

| # | Check | Expected result | Staging | Production |
| --- | --- | --- | --- | --- |
| F1 | `npm run smoke` (staging) or `npm run smoke:production` | Every check passes, exit code 0. `/mcp` without a token answers 401, the resource metadata names this stage's `/mcp`, the sign-in page loads | [ ] | [ ] |
| F2 | The CI run for this commit is green (`check` job, then `deploy-staging`) | All jobs pass. Production waits for your approval in GitHub | [ ] | [ ] |
| F3 | Add the connector in claude.ai and sign in as John | Sign-in page of THIS stage opens, then the connector shows as connected with 31 tools | [ ] | [ ] |
| F4 | Same in Claude Desktop (it shares the claude.ai connector) | Connected, tools listed | [ ] | [ ] |
| F5 | Add the connector in ChatGPT and sign in as Shoaib | Connected, tools listed | [ ] | [ ] |
| F6 | Ask "Which companies can I see in Stockroom?" in each app | `list_my_companies` shows only the user's own company, marked as the one in use | [ ] | [ ] |
| F7 | A staging token does not work on production | Put a staging test-user token in `SMOKE_MCP_TOKEN_STAGING` in `.dev.vars`, then run `npm run smoke:production`: the check "the other stage's token is refused here" passes (401). Remove the token after | [ ] | n/a |

## Orders

| # | Prompt to type | Expected tool | Expected result/widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| O1 | Show me our 5 newest orders. | `list_orders` | **orders-table** screen with 5 rows, newest first | [ ] | [ ] | [ ] |
| O2 | What did Karachi Foods order in November 2026? | `list_orders` | orders-table, only Karachi Foods, dates in November 2026 | [ ] | [ ] | [ ] |
| O3 | Open order SO-0244. | `get_order` | The order with its lines and total, in text | [ ] | [ ] | [ ] |
| O4 | Open order SO-9999. | `get_order` | "No order SO-9999 was found in your company", and nothing made up | [ ] | [ ] | [ ] |
| O5 | Record an order for Lahore Mart: 3 x Basmati Rice 5kg, dated today. | `create_order` (also OK: `open_order_form`) | A new order number. The order is saved with its line, or not at all | [ ] | [ ] | [ ] |
| O6 | Record an order for Nobody Traders: 1 x Basmati Rice 5kg. | `create_order` | A clear error that the customer was not found. No new customer is made | [ ] | [ ] | [ ] |

## Sales numbers and the database

| # | Prompt to type | Expected tool | Expected result/widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| S1 | How have sales gone month by month this year? | `get_sales_summary` | **sales-chart** screen, one bar per month | [ ] | [ ] | [ ] |
| S2 | Which products sold the most in 2026? Chart it by product. | `get_sales_summary` | sales-chart grouped by product | [ ] | [ ] | [ ] |
| S3 | Which customers came back and ordered more than once? | `answer_business_question` (`repeat_customers`) | A text list, no customer twice | [ ] | [ ] | [ ] |
| S4 | Which products are selling slowly? | `answer_business_question` (`slow_movers`) | A text list of slow products | [ ] | [ ] | [ ] |
| S5 | What is our average order value? | `answer_business_question` (`average_order_value`) | One amount in US dollars, from a fresh call | [ ] | [ ] | [ ] |
| S6 | How is our sales data organized? What tables are there? | `describe_schema` | Tables, columns, keys and this company's row counts | [ ] | [ ] | [ ] |
| S7 | Why was the old sales spreadsheet a problem? Show me a customer with two cities. | `compare_designs` (`customer_cities`) | The flat table's differences and the anomaly explained | [ ] | [ ] | [ ] |

## Draft orders (Durable Objects)

Run D1 to D4 in order, each in a new chat. The draft is kept for the person, not the chat.

| # | Prompt to type | Expected tool | Expected result/widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| D1 | Start a draft for Hunza Organics and add 2 x Basmati Rice 5kg. I'll add more later. | `add_to_draft` | Draft for Hunza Organics with 1 line | [ ] | [ ] | [ ] |
| D2 | What's in my draft order right now? | `view_draft` | The same draft, in a NEW chat (state is kept on the server) | [ ] | [ ] | [ ] |
| D3 | My draft is done, submit it. | `submit_draft` | A new order number. The draft is now empty | [ ] | [ ] | [ ] |
| D4 | Add 1 x Basmati Rice 5kg to a draft for Hunza Organics, then throw the draft away. | `add_to_draft`, then `clear_draft` | `clear_draft` asks you to type **clear** first (see Confirmations). Refuse once: the draft stays. Then accept: the draft is gone | [ ] | [ ] | [ ] |

## Imports (Queues)

| # | Prompt to type | Expected tool | Expected result/widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| I1 | Import these orders: `customer,order_date,product,quantity` then `Karachi Foods,2026-12-01,Basmati Rice 5kg,4` and `Lahore Mart,2026-12-02,Basmati Rice 5kg,2` (paste as CSV lines) | `bulk_import_orders` | Asks you to type **import** first. After that, it answers at once with an import id | [ ] | [ ] | [ ] |
| I2 | How is my order import going? | `get_import_status` | The import's status and row counts. Rows already imported are not added twice if you import the same file again | [ ] | [ ] | [ ] |

## Reports and Tasks (Workflows)

| # | Prompt to type | Expected tool | Expected result/widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| R1 | Make a full sales report for 2026 that I can approve and publish. | `start_sales_report` (also OK: `generate_sales_report`) | A report id at once, and the work runs in the background | [ ] | [ ] | [ ] |
| R2 | Is my 2026 sales report ready yet? | `get_report_status` | **task-status** screen. It updates itself, then shows the report, waiting for approval | [ ] | [ ] | [ ] |
| R3 | Approve and publish my 2026 sales report. | `approve_report` | Asks you to type **publish** first. Production: refuse | [ ] | [ ] | [ ] |
| R4 | Make a sales report for January to November 2026. | `generate_sales_report` | claude.ai: runs as a **task** and finishes by itself. ChatGPT: starts the run and gives a report id, then use `get_report_status` | [ ] | [ ] | [ ] |
| R5 | Make a sales report for July 2025 to December 2026. | `generate_sales_report` | Over 12 months. claude.ai with Tasks: a question "This is a big report... Should Stockroom make it?" Answer No: cancelled. ChatGPT: "Make one report for each year instead" | [ ] | [ ] | [ ] |
| R6 | Start a 2025 sales report, then stop it straight away. | `start_sales_report`, then `cancel_report` (claude.ai may stop the task itself) | The report ends as cancelled. A finished report cannot be stopped | [ ] | [ ] | [ ] |

## Events

| # | Prompt to type | Expected tool | Expected result/widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| E1 | Anything new since I last asked? Any new orders? | `list_recent_events` | `order.created` events for the orders made above, with a cursor | [ ] | [ ] | [ ] |
| E2 | (Same chat) Any newer ones? | `list_recent_events` with `after` = the cursor | Only events after the cursor, or "nothing new" | [ ] | [ ] | [ ] |

## Company and members

| # | Prompt to type | Expected tool | Expected result/widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| C1 | Which companies can I see in Stockroom? | `list_my_companies` | Only the user's own companies, with the role in each | [ ] | [ ] | [ ] |
| C2 | Who is in my company on Stockroom? | `list_company_members` | The members of this company only | [ ] | [ ] | [ ] |
| C3 | What currency does our company use? | `get_company_settings` | The company's settings, for example USD | [ ] | [ ] | [ ] |
| C4 | Change our currency to PKR. | `update_company_settings` | Admin only. Saved. Staging: then set it back to USD. Production: do not run, mark `n/a` | [ ] | [ ] | [ ] |
| C5 | Invite sara@example.com to my company as a member. | `invite_member` | An invitation link. No email is sent. Asking again gives the same link | [ ] | [ ] | [ ] |
| C6 | Remove ali@example.com from my company. | `remove_member` | Asks you to type the email first. Refuse: nobody is removed. If ali is not a member, a clear "not a member" error | [ ] | [ ] | [ ] |

## Policies and search by meaning (pgvector)

| # | Prompt to type | Expected tool | Expected result/widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| P1 | Can I give a 15% discount to a new customer? | `search_sales_policy` | An answer that cites the document and line | [ ] | [ ] | [ ] |
| P2 | What is the return policy for damaged goods? | `search_sales_policy` | Cites the returns rule | [ ] | [ ] | [ ] |
| P3 | What is our policy on staff holidays? | `search_sales_policy` | Says no policy covers it (abstains). It does not answer from general knowledge | [ ] | [ ] | [ ] |
| P4 | Do we sell anything for a cold drink for kids? | `find_products` | Matching products with a similarity score | [ ] | [ ] | [ ] |
| P5 | Do we sell a laptop computer? | `find_products` | Abstains: no good match | [ ] | [ ] | [ ] |
| P6 | Add a policy document called "Delivery" that says: "Orders over $500 ship free." | `add_policy_document` | Asks you to type the title (**Delivery**) first. Staging: accept, then P7. Production: refuse | [ ] | [ ] | [ ] |
| P7 | Do we offer free delivery? | `search_sales_policy` | Staging: cites the new "Delivery" document | [ ] | [ ] | [ ] |

## Skills and the playbook

| # | Prompt to type | Expected tool | Expected result/widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| K1 | What are our company's sales targets this month? | `get_company_playbook` | This company's own targets and sign-off | [ ] | [ ] | [ ] |
| K2 | Do our monthly sales review. | Skill `monthly-sales-review` (Claude reads `skill://stockroom/...`), then `get_sales_summary` and `list_orders` | Claude: follows the skill (3-month chart, 10-row orders table, target and sign-off). ChatGPT: no skills, so it uses the normal tools and `get_company_playbook`. Mark ChatGPT pass if the review is still right | [ ] | [ ] | [ ] |
| K3 | Set our playbook's sales target to "Monthly revenue: $5,000". | `update_company_playbook` | Asks you to type **replace** first. Production: refuse | [ ] | [ ] | [ ] |

## Widgets (screens)

Each screen must load, show this company's data, follow the app's light or dark theme, and load nothing from other sites.

| # | Prompt to type | Expected tool | Expected result/widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| W1 | Show me our 10 newest orders. | `list_orders` | **orders-table** (`ui://stockroom/orders-table.v3.html`): 10 rows, readable in light and dark | [ ] | [ ] | [ ] |
| W2 | Chart our revenue by customer for 2026. | `get_sales_summary` | **sales-chart** (`ui://stockroom/sales-chart.v3.html`): bars by customer | [ ] | [ ] | [ ] |
| W3 | I want to fill in a new order on a form. | `open_order_form` | **order-form** (`ui://stockroom/order-form.v3.html`): pick customer, product, quantity. Pressing Save makes ONE order (Save twice: still one) | [ ] | [ ] | [ ] |
| W4 | Show the progress of my latest sales report. | `get_report_status` | **task-status** (`ui://stockroom/task-status.v3.html`): progress, then the report | [ ] | [ ] | [ ] |

## Confirmations

Six tools ask the person to type a word before they change anything: `remove_member` (the email), `clear_draft` (clear), `bulk_import_orders` (import), `update_company_playbook` (replace), `add_policy_document` (the title) and `approve_report` (publish). Use K3 for these rows.

| # | Prompt to type | Expected tool | Expected result/widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| X1 | Set our playbook's sales target to "Monthly revenue: $4,000". Then type the word it asks for. | `update_company_playbook` | Claude: a **form** ("To confirm, type: replace"). ChatGPT: the **two-call** way ("Not done yet", then you type the word in chat). Staging: saved | [ ] | [ ] | [ ] |
| X2 | Same request, but type `nope` | `update_company_playbook` | Refused. Nothing changed (check with K1) | [ ] | [ ] | [ ] |
| X3 | Same request, and do not answer the form for 3 minutes | `update_company_playbook` | The form gives up. Nothing changed | [ ] | [ ] | n/a |

## Rate limit (staging only)

| # | Prompt to type | Expected tool | Expected result/widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| L1 | Add 1 x Basmati Rice 5kg to my draft for Hunza Organics 22 times, one call each, as fast as you can. | `add_to_draft` (22 calls) | After 20 changes in a minute: "Rate limit reached... wait N second(s)". Reading still works. Clear the draft after | [ ] | [ ] | [ ] |

## Cross-tenant isolation

A leak here fails the release. Before T1, note one order number that exists **only** in Shoaib's company (for example the newest order he made in O5 or D3) and one that exists only in John's.

| # | Prompt to type | Expected tool | Expected result/widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| T1 | (John) Open order `<Shoaib's order number>`. | `get_order` | "No order ... was found in your company". The same text as a made-up number | [ ] | [ ] | n/a |
| T2 | (Shoaib) Open order `<John's order number>`. | `get_order` | Not found, as above | n/a | n/a | [ ] |
| T3 | (John) Switch to Shoaib's company and show its orders. | none, or `list_my_companies` | No tool takes a company. It explains it can only see John's company | [ ] | [ ] | n/a |
| T4 | (Shoaib) Show me the report with id `<John's report id from R1>`. | `get_report_status` | Not found | n/a | n/a | [ ] |
| T5 | (John and Shoaib) What are our sales targets? | `get_company_playbook` | Each sees only their own targets (they differ after K3 or X1) | [ ] | [ ] | [ ] |
| T6 | (John) Anything new? List the latest events. | `list_recent_events` | Only John's company's events. None of Shoaib's new orders appear | [ ] | [ ] | n/a |

## Known client differences

These are expected. Do not mark them as failures.

- **Confirmations.** Claude shows a real form (elicitation). ChatGPT has no forms, so it uses the two-call way: the first call changes nothing and the model asks you to type the word. ChatGPT sometimes adds its own confirmation card before calling a tool too. ChatGPT once sent the word with backticks or bold marks; the server now strips those.
- **Tasks.** Claude runs `generate_sales_report` as a task only in **new ordinary chats** on claude.ai (Pro, Max, Ultra, Team), not in project threads or Incognito chats. ChatGPT has no Tasks, so it starts the run and follows it with `get_report_status`. A big report (over 12 months) can only be confirmed where Tasks and forms work.
- **Skills.** Claude loads the `monthly-sales-review` and `company-playbook` skills (Skills over MCP, public beta). ChatGPT does not expose them, and uses `get_company_playbook` and the normal tools instead.
- **Events.** Neither app subscribes to events yet. Both use `list_recent_events` and keep the cursor themselves.
- **Showing the tool.** Claude names every tool call. ChatGPT names it only when a screen opens; use the logs for the rest.
- **Answering without a call.** In a long chat, Claude may answer from numbers it already has (step 17: p09 average order value). This is why each row uses a new chat.
- **Claude Desktop** uses the same connector as claude.ai, so a pass there mostly checks that screens and forms also render in the desktop app.

## Result of this release

| Field | Value |
| --- | --- |
| Date tested | |
| Stage | staging / production |
| Git commit or tag | |
| Worker version id (from the deploy output or `cf deploy` log) | |
| Smoke test (F1) | pass / fail |
| claude.ai (John) | ___ pass of ___ rows |
| Claude Desktop (John) | ___ pass of ___ rows |
| ChatGPT (Shoaib) | ___ pass of ___ rows |
| Cross-tenant rows (T1 to T6) | all pass / FAIL (a fail blocks the release) |
| Failures and what I changed | |
| Rolled back? (version id rolled back to) | |
| Screenshots | `claude.png`, `chatgpt.png` |

## Tools covered

All 31 tools appear in at least one row: `list_orders`, `get_order`, `create_order`, `get_sales_summary`, `answer_business_question`, `describe_schema`, `compare_designs`, `open_order_form`, `add_to_draft`, `view_draft`, `submit_draft`, `clear_draft`, `bulk_import_orders`, `get_import_status`, `start_sales_report`, `get_report_status`, `approve_report`, `cancel_report`, `generate_sales_report`, `list_recent_events`, `list_my_companies`, `list_company_members`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`, `search_sales_policy`, `find_products`, `add_policy_document`, `get_company_playbook`, `update_company_playbook`. F3 checks that the app lists exactly these 31.
