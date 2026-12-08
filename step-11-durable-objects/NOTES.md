# Step 11 notes

**Live server:** https://learn-mcp-step-11.shoaib76-mcp.workers.dev/mcp

The step 10 sales server, plus a memory for each person. A Durable Object is one small object with its own storage. Each person in each company has one, and it keeps their draft order and counts their changes.

## What I built

| Tool | What it does |
| --- | --- |
| `add_to_draft` | Puts products on the draft, sets its customer, or both |
| `view_draft` | Shows the draft with today's prices |
| `clear_draft` | Throws the draft away |
| `submit_draft` | Records the draft as a real order in Neon, with the same code as `create_order` |

- **The object:** the class `UserState`, in `src/user-state.ts`.
- **The rate limit:** at most 20 changes a minute for each person. All nine write tools check it first (`src/write-limit.ts`). The error says how many seconds to wait.
- **The alarm:** a draft nobody changes for 24 hours is deleted.
- **No double orders:** the draft's id is saved with the order, so sending the same draft twice makes only one order. The draft is cleared only after the order is saved.
- **The `/mcp` handler still keeps nothing.** It finds the object again by its name on every call. The old `McpAgent` class made one object per chat connection instead.

## Why a Durable Object

| Place | Why it does not fit a draft and a counter |
| --- | --- |
| The Worker's memory | It can be lost at any time, and each copy of the Worker has its own |
| Workers KV | It can be a minute out of date, so a counter would be wrong |
| Neon | It works, but a draft is not a business record yet |

A Durable Object runs one piece of code at a time, so two calls at the same moment cannot both read an old count.

## Tenant isolation

- Each object's name is `org:<orgId>:user:<userId>`. Both parts come from the verified token, never from tool input.
- A test checks that the same user ID in two companies gets two different objects. When I took the company out of the name on purpose, tests failed, as they should.
- The cross-tenant tests from the earlier steps still pass.

## Test results

**Automated:** `npm test` passes **296 tests in 12 files**. The typecheck is clean. One test makes truly simultaneous calls and checks that only 20 get through.

**Live, on the deployed server** (8 December 2026):

| Test | John in Claude (shared database) | Shoaib in ChatGPT (dedicated database) |
| --- | --- | --- |
| Build a draft over several messages and submit it | SO-0245, Karachi Foods, $175.50 | SO-0246, Lahore Mart, $57.50 |
| Many fast changes | 20 worked, the 21st was refused | 20 worked, the 21st was refused |

Screenshots: [claude.png](claude.png) and [chatgpt.png](chatgpt.png).

## Resources made for this step

This step is in a second Cloudflare account, because the first had no room for two more Hyperdrive configs.

| What | Name |
| --- | --- |
| Worker | `learn-mcp-step-11` |
| Durable Object | class `UserState`, binding `USER_STATE` |
| D1 (sign-in data and the tenant directory) | `learn-mcp-step-11-auth` |
| KV (settings cache) | `learn-mcp-step-11-cache` |
| Neon branch | `step-11`, with `neondb` and `stockroom_enterprise` |
| Hyperdrive (caching off) | one for the shared database, one for the dedicated database |

## Reflection

<!-- Write these three lines yourself, in your own words. -->
What I learned: ...
What was hard, and how I got past it: ...
What I will learn next on my own: ...
