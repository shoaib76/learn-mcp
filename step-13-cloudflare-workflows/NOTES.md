# Step 13 notes

**Live server:** https://learn-mcp-step-13.shoaib76-mcp.workers.dev/mcp

The step 12 sales server, plus yearly sales reports. A Cloudflare Workflow makes the report in the background, waits for an admin to approve it, and then publishes it to the company.

## What I built

| Tool | What it does |
| --- | --- |
| `start_sales_report` | Starts a report for one year and gives back its id at once |
| `get_report_status` | Shows what the job is doing now and, when it is ready, the report |
| `approve_report` | Admins only. Sends the approval that the job waits for |

The Workflow is in `src/report-workflow.ts`. Its steps:

| Step | Why it is safe to run twice |
| --- | --- |
| begin | It only notes that the job has started, and which order is the newest |
| read orders 1, 2, 3... (200 orders each) | It only reads orders, up to the order noted at the start |
| compute totals | It only adds up what the earlier steps saved |
| save report | It saves only while the report is still being made |
| wait for approval | It waits for up to 7 days |
| publish | It publishes only a report that is waiting |

## How a Workflow helps

- **Saved steps:** Cloudflare saves the result of each finished step. After a crash or a new deploy, the job goes on from there.
- **Retries:** a step that fails is tried 4 more times, with a longer wait each time.
- **Waiting is free of work:** while the job waits for approval, it sleeps and uses no CPU.
- **The report itself is in Neon.** On the free plan, Cloudflare forgets a finished job after 3 days.

| Use | For |
| --- | --- |
| A Workflow | One job with steps in order, waiting, and a status |
| A Queue (step 12) | Many separate pieces of work |
| A Durable Object (step 11) | Small state that must always be right |

## Tenant isolation

- Every run carries the tenant envelope (`orgId`, `userId`, `requestId`).
- Another company cannot see or approve a report. It gets the same "not found" as for an id that does not exist.
- A member sees a colleague's report only after it is published. Admins see all of their company's reports.

## Rights are checked again at run time

Right before publishing, the Workflow checks in D1 that the approver is still an admin and that the person who started the report is still a member. If not, the report ends as `refused`. One test demotes the approver between the approval and the publishing, and the report is not published. When I took this check out on purpose, that test failed, as it should.

## Test results

**Automated:** `npm test` passes **372 tests in 14 files**. The typecheck is clean. One test makes a step fail twice and checks that it is tried again.

**Live, on the deployed server** (8 December 2026):

| Test | John in Claude (shared database) | Shoaib in ChatGPT (dedicated database) |
| --- | --- | --- |
| Start a report | 2026 | 2025 |
| Check it: waiting for approval | 223 orders, $21,004.82 | 21 orders, $2,095.43 |
| Approve it | Published | Published |

In both chats, the model noticed that orders from earlier steps were missing. That is right: step 13 has its own sign-in accounts and fresh sample data.

Screenshots: [claude.png](claude.png) and [chatgpt.png](chatgpt.png).

## Resources made for this step

| What | Name |
| --- | --- |
| Worker | `learn-mcp-step-13` |
| Workflow | `learn-mcp-step-13-sales-reports`, binding `SALES_REPORTS` |
| Queues | `learn-mcp-step-13-order-imports` and `learn-mcp-step-13-order-imports-dlq` |
| Durable Object | class `UserState`, binding `USER_STATE` |
| D1 (sign-in data and the tenant directory) | `learn-mcp-step-13-auth` |
| KV (settings cache) | `learn-mcp-step-13-cache` |
| Neon branch | `step-13`, with `neondb` and `stockroom_enterprise` |
| Hyperdrive (caching off) | one for the shared database, one for the dedicated database |

## Reflection

<!-- Write these three lines yourself, in your own words. -->
What I learned: ...
What was hard, and how I got past it: ...
What I will learn next on my own: ...
