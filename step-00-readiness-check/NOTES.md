# Step 00: Readiness check notes

Date: 2026-11-29 · Machine: Windows 11, PowerShell · Fork: https://github.com/shoaib76/learn-mcp

## Tool versions

| Tool | Version |
| --- | --- |
| Node.js (`node --version`) | v24.11.1 (version 24 or later: yes) |
| npm (`npm --version`) | 11.19.0 |
| Git (`git --version`) | 2.52.0.windows.1 |
| Wrangler (`npx wrangler --version`) | 4.169.1 |

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Pending: I still have to commit, tag `step-00-done` and push in GitHub Desktop | Nothing yet |
| 2. The terminal | Yes | Nothing |
| 3. Reading TypeScript | Yes (answers below) | Nothing |
| 4. HTTP, JSON and APIs | Yes | Nothing |
| 5. SQL basics | Yes (answer below) | Nothing |
| 6. Keeping secrets safe | Yes | Nothing |
| 7. Working with Claude in a Claude project | Yes: the project has my local folder and fork, and Claude ran commands without committing or pushing | Nothing |

## My answers

**2. The terminal.** `$env:STOCKROOM_ENV = "dev"` then `echo $env:STOCKROOM_ENV` printed `dev`. A new terminal window prints nothing, because an environment variable set this way lives only in that one PowerShell process (and the programs it starts). A new window is a new process that never got it.

**3. Reading TypeScript.**
1. `{ ok: false, message: "sku and a positive whole quantity are required" }`, because `quantity` must be a whole number (`.int()`) and 2.5 isn't, so validation fails before any request is sent.
2. `fetch` returns a promise; `await` waits for the response before the next line uses `res`.
3. `{ ok: false, message: "Stock service answered 404" }`, because `res.ok` is false for any status outside 200 to 299.

**4. HTTP, JSON and APIs.** `curl.exe -i https://api.github.com/repos/panaversity/learn-mcp` returned `HTTP/1.1 200 OK`, `Content-Type: application/json; charset=utf-8` and `"default_branch": "main"`. A repo that doesn't exist would return `404 Not Found`. An `Authorization: Bearer <token>` header proves who is calling, so the server can decide what they may do.

**5. SQL basics.** One row: `Karachi Foods | 500`. `WHERE o.total > 100` removes order 12 (50) before grouping, so Lahore Traders has no rows left. `orders.customer_id` is a foreign key pointing at the primary key `customers.id`.

**6. Keeping secrets safe.** `.gitignore` lines 11 to 13: `.dev.vars`, `.dev.vars.*` and `!.dev.vars.example`. Locally a Worker reads `NEON_URL` from `.dev.vars`; in production from a secret set with `wrangler secret put NEON_URL`. If I pushed a real key, I rotate it first (make a new key, revoke the old one), because deleting the commit isn't enough on a public fork.
