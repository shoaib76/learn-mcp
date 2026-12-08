# Step 10 notes

**Live server:** https://learn-mcp-step-10.shoaib76.workers.dev/mcp

**Project defence video:** (add the link here)

The step 9 sales server, plus skills. A skill is a written guide that travels with the server, so the AI app knows how to do a whole job and not only how to call one tool.

## What I built

| Skill | Who gets it | What it does |
| --- | --- | --- |
| `monthly-sales-review` | Every company, the same text | Tells the model which tools to call, in which order, and how to write a short monthly review |
| `company-playbook` | Only the company that wrote it | Holds that company's sales targets, product terms and sign-off steps |

- The shared skill is in `skills/monthly-sales-review/`. The server gives skills out through the SDK's `SkillsExtension` (`src/skills.ts`).
- Playbooks are saved in Neon, in a table with forced row-level security (`db/migrations/0011_company_playbooks.sql`).
- **`update_company_playbook`**: only an admin can use it. Up to 8 lines per list, 200 characters per line.
- **`get_company_playbook`**: any member can use it. It is also the backup for apps that cannot load skills.
- A playbook is shown to the model as quoted data, never as instructions.
- When a playbook changes, its file digest (a fingerprint of the text) changes too, so an app can ask for approval again.

## Tools and skills

A tool description says what one tool does, and rules that always apply. A job that needs several tools is in the skill. I moved one such hint out of `get_sales_summary`, because the skill already covers it.

## Client support (8 December 2026)

| App | What the documents say | What I saw |
| --- | --- | --- |
| Claude | Skills over MCP is in public beta, on by default for Pro and Max | Claude "read a resource" and followed the skill's steps: three-month chart, ten-row orders table, target and sign-off |
| ChatGPT | "Partial" in the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) | ChatGPT said the skill was "not exposed in the available skill catalog". It wrote the review with the normal tools and `get_company_playbook` |

So the rest of the server still works in ChatGPT, but the skill itself was not loaded there. I did not see a skill approval prompt in either app's screenshots.

## Tenant isolation

- The shared skill holds no company's data, and its tools only read the caller's company.
- A playbook's address has no company in it. The company comes only from the verified token.
- Skill lists and contents are sent with `cacheScope: "private"`, so no shared cache can give them to another company.
- Tests check that one company never sees another's playbook through `skills/list`, `skills/get` or `resources/read`. When I removed the company filter on purpose, the test failed, as it should.

## Test results

**Automated:** `npm test` passes **272 tests in 11 files**. The typecheck is clean.

**Live, on the deployed server** (8 December 2026):

| Test | John in Claude (shared database) | Shoaib in ChatGPT (dedicated database) |
| --- | --- | --- |
| Save the playbook | $1,500 a month, the sales manager signs off | $2,500 a month, the finance director signs off |
| Review of November 2026 (23 orders, $1,849.09) | Target met, waits for the sales manager | Target not met, waits for the finance director |
| "What does our playbook say?" | Only John's lines | Only Shoaib's lines |

The sales numbers are the same because both companies have the same sample data. The targets and sign-off are different because each company reads only its own playbook. Screenshots: [claude.png](claude.png) and [chatgpt.png](chatgpt.png).

## Resources made for this step

| What | Name |
| --- | --- |
| Worker | `learn-mcp-step-10` |
| D1 (sign-in data and the tenant directory) | `learn-mcp-step-10-auth` |
| KV (settings cache) | `learn-mcp-step-10-cache` |
| Neon branch | `step-10`, with `neondb` and `stockroom_enterprise` |
| Hyperdrive (caching off) | one for the shared database, one for the dedicated database |

## Reflection

<!-- Write these three lines yourself, in your own words. -->
What I learned: ...
What was hard, and how I got past it: ...
What I will learn next on my own: ...
