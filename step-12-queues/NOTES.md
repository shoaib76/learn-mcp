# Step 12 notes

**Live server:** https://learn-mcp-step-12.shoaib76-mcp.workers.dev/mcp

The step 11 sales server, plus bulk imports. A user pastes many orders into the chat, the server answers at once, and a Cloudflare Queue saves the orders in the background.

## What I built

| Tool | What it does |
| --- | --- |
| `bulk_import_orders` | Admins only. Puts up to 500 rows on the queue and gives back an import id |
| `get_import_status` | Shows how many rows were saved, which failed and why |

How one import runs:

1. The tool checks the file, notes the import in Neon, and sends messages of 50 rows each to the queue.
2. The consumer, in the same Worker (`src/queue-consumer.ts`), takes the messages and saves the orders.
3. A bad row is written down with its reason. The good rows are still saved.

## What can go wrong, and what happens

| Problem | What happens |
| --- | --- |
| The queue delivers a message twice | No order is made twice, because each row's result has its own key in the database |
| The database is down | The message is tried 3 more times, 15 seconds apart |
| It still fails | It goes to the dead-letter queue. The same Worker reads that queue and marks the rows failed, so the import still ends |
| The same file is sent again | Only the rows that are missing are saved |

## Why a queue

Saving many rows inside one tool call could time out. A queue keeps the work safe, tries again by itself, and lets the chat go on. A Workflow (step 13) is better for one job with steps in a fixed order.

## Tenant isolation

- Every message carries the tenant envelope (`orgId`, `userId`, `requestId`). The consumer checks it again in D1 before it writes anything.
- A message cannot write into another company's import. Tests check this.
- If the person is removed, or is no longer an admin, in the middle of an import, the remaining messages are refused. Tests check both.
- `get_import_status` shows only the user's own imports.

## When MCP File Uploads arrive

Today the whole file goes through the chat as text, so the model must copy every row, and the file must be small. With file uploads:

- The app would send the file straight to storage, for example Cloudflare R2, under a name that starts with `org:<orgId>:`. The server makes that name, never the user.
- `bulk_import_orders` would take the uploaded file instead of the CSV text. It would check that the file belongs to the caller's company.
- The consumer would read the file from storage in pieces, so files could be much bigger.
- The row checks, the envelope and `get_import_status` would stay the same.

## Test results

**Automated:** `npm test` passes **340 tests in 13 files**. The typecheck is clean.

**Live, on the deployed server** (8 December 2026):

| Test | John in Claude (shared database) | Shoaib in ChatGPT (dedicated database) |
| --- | --- | --- |
| Rows sent | 10 | 5 |
| Saved as orders | 6 (SO-0245 to SO-0250) | 3 (SO-0245 to SO-0247) |
| Refused, with a reason | 4: unknown customer, bad date, quantity 0, unknown product | 2: unknown customer, bad date |

Screenshots: [claude.png](claude.png) and [chatgpt.png](chatgpt.png).

## Resources made for this step

| What | Name |
| --- | --- |
| Worker | `learn-mcp-step-12` |
| Queue | `learn-mcp-step-12-order-imports`, binding `ORDER_IMPORTS` |
| Dead-letter queue | `learn-mcp-step-12-order-imports-dlq` |
| Durable Object | class `UserState`, binding `USER_STATE` |
| D1 (sign-in data and the tenant directory) | `learn-mcp-step-12-auth` |
| KV (settings cache) | `learn-mcp-step-12-cache` |
| Neon branch | `step-12`, with `neondb` and `stockroom_enterprise` |
| Hyperdrive (caching off) | one for the shared database, one for the dedicated database |

## Reflection

<!-- Write these three lines yourself, in your own words. -->
What I learned: ...
What was hard, and how I got past it: ...
What I will learn next on my own: ...
