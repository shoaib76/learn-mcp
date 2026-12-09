# Step 14 notes

**Live server:** https://learn-mcp-step-14.shoaib76-mcp.workers.dev/mcp

The step 13 sales server, plus **MCP Tasks** (`io.modelcontextprotocol/tasks`). A sales report now runs as a task: the app gets a task handle at once, follows it, and gets the finished report by itself. The step 13 Workflow still does the work, and the task id is the Workflow run's id.

## What I built

| Tool or method | What it does |
| --- | --- |
| `generate_sales_report {from, to}` | Makes a report for any months (`YYYY-MM`, at most 60). For an app that knows Tasks, the answer is a task handle. For other apps, it starts the run and gives back the report id |
| `tasks/get` | The task's status (`working`, `input_required`, `completed`, `failed`, `cancelled`), progress ("200 of 244 orders"), the question, and the result when it is done |
| `tasks/update` | Takes the user's answer to the question |
| `tasks/cancel` | Stops the task: it marks the report cancelled in Neon, then terminates the Workflow run |
| `cancel_report` | The same stop, for apps without Tasks |
| `get_report_status` | Now shows a progress screen (`ui://stockroom/task-status.v1.html`) |

The server now has **30 tools** (14 that change things) and **4 screens**.

## A long report asks first

A report for more than 12 months goes to `input_required` with a small form: "This is a big report: 18 months and 244 orders. Should Stockroom make it?". The Workflow waits for the answer with `step.waitForEvent` (up to 1 day) and reads nothing until then.

- Yes: it goes on. No, decline or closing the form: it ends as `cancelled`. No answer in a day: `cancelled`.
- An app that cannot show the question (no Tasks, or no form elicitation) gets "make one report for each year instead". ChatGPT did exactly that.

## Why `generate_sales_report` has no screen

Claude never runs a tool as a task if that tool shows a screen (an MCP App view). So the screen is on `get_report_status`, and the task tool has none.

## Tenant isolation

- Every run carries the tenant envelope (`orgId`, `userId`, `requestId`).
- A task belongs to the person who started it, in that company. Another company's task, a colleague's task and a made-up id all get the same `Task not found` error, from `tasks/get`, `tasks/update` and `tasks/cancel`.
- The same person in their other company cannot reach the task either.
- A dedicated company's tasks live in its own database.

## Rights are checked again at run time

- The answer to the question must come from the same user and company that started the report. A forged answer from anyone else cancels the report.
- When the answer arrives, the Workflow checks in D1 that the user is still a member. A test removes the user while the task waits for input: the report is cancelled and no order is read.
- A removed user can no longer answer, look at or stop the task (HTTP 403).

When I broke each of these checks on purpose (6 checks in all, including the owner check, the terminate call and the capability check), a test failed every time, as it should.

## Client support

| App | Tasks | What happens |
| --- | --- | --- |
| Claude (claude.ai) | Yes, in **new ordinary chats** on Pro, Max, Ultra and Team | Runs the report as a task, shows the question, and can stop it. Not in project threads or Incognito chats |
| ChatGPT | Not documented anywhere I could find | Uses the plain way: `generate_sales_report`, then `get_report_status` |

The MCP client matrix lists no Tasks entry for Claude or ChatGPT yet.

## Test results

**Automated:** `npm test` passes **407 tests in 15 files**, 33 of them in `test/tasks.test.ts`. The typecheck is clean.

**Live, on the deployed server** (9 December 2026):

| Test | John in Claude (shared database, with Tasks) | Shoaib in ChatGPT (dedicated database, no Tasks) |
| --- | --- | --- |
| January to November 2026 | Task, finished by itself: 223 orders, $21,004.82 | |
| December 2025 to November 2026 | | 244 orders, $23,100.25, then approved and published |
| June 2025 to November 2026 (18 months) | The question appeared; after "yes": 244 orders, $23,100.25, approved and published | Refused, so it made one report for each year (21 orders, $2,095.43 and 223 orders, $21,004.82) |
| Stop a report | Stopped while it waited for the answer: `cancelled`, 0 orders read | |
| Progress screen | Shown | Shown |

Screenshots: [claude.png](claude.png) and [chatgpt.png](chatgpt.png).

## Resources made for this step

| What | Name |
| --- | --- |
| Worker | `learn-mcp-step-14` |
| Workflow | `learn-mcp-step-14-sales-reports`, binding `SALES_REPORTS` |
| Queues | `learn-mcp-step-14-order-imports` and `learn-mcp-step-14-order-imports-dlq` |
| Durable Object | class `UserState`, binding `USER_STATE` |
| D1 (sign-in data and the tenant directory) | `learn-mcp-step-14-auth` |
| KV (settings cache) | `learn-mcp-step-14-cache` |
| Neon | a second free project, `learn-mcp-2` (the first one has the 10 branches the free plan allows), branch `step-14`, with `neondb` and `stockroom_enterprise` |
| Hyperdrive (caching off) | one for the shared database, one for the dedicated database |

## Reflection

<!-- Write these three lines yourself, in your own words. -->
What I learned: ...
What was hard, and how I got past it: ...
What I will learn next on my own: ...
