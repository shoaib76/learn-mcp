# Step 01 notes

**Live MCP URL:** https://learn-mcp-step-01.shoaib76.workers.dev/mcp

## What is here

| File | What it does |
| --- | --- |
| `src/index.ts` | The Worker. It creates the MCP handler once and sends every `/mcp` request to it. `/` shows a short "running" message. |
| `src/server.ts` | `createServer()` builds a new MCP server with two tools, `greet` and `get_time`. It runs once for every request. |
| `test/stateless.test.ts` | Sends 20 `greet` calls at the same time and checks each answer has its own name. Also checks the bad time zone error. |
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

## What I checked

- `npm run typecheck`: no errors
- `npm test`: 2 tests passed
- Local calls with `wrangler dev`: `greet`, `get_time` (Asia/Karachi) and a bad time zone all answered correctly
- Live URL (29 Nov 2026): `greet` with "Shoaib" answered "Hello, Shoaib!" from Cloudflare
