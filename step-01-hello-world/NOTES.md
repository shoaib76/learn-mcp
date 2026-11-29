# Step 01 notes

**Live MCP URL:** https://learn-mcp-step-01.shoaib76.workers.dev/mcp

**Done when:** Stockroom's customers can open Claude or ChatGPT, connect to my live `/mcp` URL, and get an answer from my `greet` and `get_time` tools.

## What I built

A small remote MCP server on Cloudflare Workers with two tools. `greet` says hello to a person by name. `get_time` tells the time, in UTC or in a time zone you choose. Claude and ChatGPT both connect to it by URL and call the tools (see `claude.png` and `chatgpt.png`).

## What is here

| File | What it does |
| --- | --- |
| `src/index.ts` | The Worker. It creates the MCP handler once and sends every `/mcp` request to it. `/` shows a short "running" message. |
| `src/server.ts` | `createServer()` builds a new MCP server with two tools, `greet` and `get_time`. It runs once for every request. |
| `test/stateless.test.ts` | 7 tests. The main one sends 20 `greet` calls at the same time and checks each answer has its own name. Others check the tool list, an empty name, UTC, Karachi time, a bad time zone and an unknown path. |
| `wrangler.jsonc` | Cloudflare settings: Worker name `learn-mcp-step-01`, entry file, compatibility date. |
| `tsconfig.json` | TypeScript settings. TypeScript only checks types; Wrangler builds the code. |
| `vitest.config.ts` | Runs the tests inside the real Workers runtime. |
| `worker-configuration.d.ts` | Types made by `wrangler types`. Do not edit by hand. |
| `.dev.vars.example` | Step 01 has no secrets. Later steps put local secrets in `.dev.vars` (never committed). |

## Run it on your computer

```powershell
cd step-01-hello-world
npm install
npm run dev
```

The server runs at `http://localhost:8787/mcp`.

To look at it with the MCP Inspector, open a second terminal and run:

```powershell
npx @modelcontextprotocol/inspector
```

In the Inspector, choose **Streamable HTTP**, enter `http://localhost:8787/mcp`, click **Connect**, then **List Tools**, and call `greet` and `get_time`.

## Test it

```powershell
npm run typecheck
npm test
```

## Deploy it

```powershell
npx wrangler login
npm run deploy
```

Wrangler prints the public URL. Add `/mcp` at the end and put that URL at the top of this file.

## Why the server is made inside the factory

If one `McpServer` were made once at module level, every request that the same Worker copy handles would share it. While one request is still running, another could start on the same object, so their messages and replies could get mixed up, and anything a request left behind would leak into the next one. Making a new server for each request means each request is alone. No data stays in memory between requests; later steps keep data in KV, D1 or Neon.

## Choices I made

- **Cloudflare Workers**, because Claude and ChatGPT need a server on the internet, and Workers are free to start with no server to look after.
- **`createMcpHandler` with a new server for each request** (not the old `McpAgent`), so the server keeps nothing in memory.
- **Tight input rules** with `zod`: a name must be 1 to 100 letters, a time zone at most 64.
- **`readOnlyHint: true`** on both tools, because they only read and change nothing.
- **A clear error, not a crash**, for a wrong time zone, so the AI can fix it and try again.
- **No secrets** in this step. `.dev.vars.example` is only a placeholder.

## What I learned

- An MCP server is like a kitchen with a menu of tools. Claude and ChatGPT are the customers, and `/mcp` is the door.
- The AI picks a tool by reading its description, so clear words matter as much as code.
- "Stateless" means every request gets a fresh server. Data that must last goes in a store, never in memory.

## What I checked

- `npm run typecheck`: no errors
- `npm test`: 7 tests passed
- Local calls with `wrangler dev`: `greet`, `get_time` (Asia/Karachi) and a bad time zone all answered correctly
- Live URL (29 Nov 2026): `greet` with "Shoaib" answered "Hello, Shoaib!" from Cloudflare
