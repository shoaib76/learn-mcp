# Step 02 notes

**Live MCP URL:** https://learn-mcp-step-02.shoaib76.workers.dev/mcp

**Done when:** a Stockroom sales rep can say "save a note about my call with Ali at Karachi Foods", "show my notes", "read that note" or "delete it" in Claude or ChatGPT, and the model picks the right tool every time.

## What I built

My step 1 server, changed into a sales-notes server with four tools:

| Tool | What it does | Annotation |
| --- | --- | --- |
| `list_notes` | Shows saved notes (id, title, kind, customer, follow-up date), 1 to 50 at a time (newest first inside each page), with a `nextCursor` for the next page | read only |
| `get_note` | Shows the full text of one note by its id | read only |
| `create_note` | Saves a new note: title, text, kind (`call`, `meeting`, `email`, `task`, `other`), customer and follow-up date | writes, not destructive |
| `delete_note` | Deletes one note for good | destructive |

The notes are kept in **Cloudflare Workers KV** (binding `NOTES`), not in the Worker's memory. Every tool returns a short sentence for people **and** `structuredContent` that matches its `outputSchema`.

I also wrote a deliberately bad tool (`src/bad-example/bad-notes-tool.ts`, never put on the server) and compared it with the good ones in [`TOOL-DESIGN.md`](TOOL-DESIGN.md).

## What is here

| File | What it does |
| --- | --- |
| `src/index.ts` | The Worker. Creates the MCP handler once and sends `/mcp` requests to it. |
| `src/server.ts` | `createServer()` builds a new MCP server with the four notes tools, for every request. |
| `src/notes.ts` | All the KV reading and writing: create, get, list (with pages), delete. |
| `src/bad-example/bad-notes-tool.ts` | The bad example. Not used by the server. |
| `TOOL-DESIGN.md` | Bad vs good, side by side, and why the good tools get called correctly. |
| `test/notes.test.ts` | 17 tests of the four notes tools (see "What I checked"). |
| `test/bad-design.test.ts` | 7 tests comparing the bad tool with the good tools. |
| `wrangler.jsonc` | Worker name `learn-mcp-step-02` and the `NOTES` KV binding. |

## Why memory would fail

Cloudflare runs many copies of my Worker in many cities, and starts and stops them whenever it likes. If I kept notes in a variable, a note saved on the copy in Karachi would not exist on the copy in Dubai that answers the next call, and it would vanish completely when the copy stops. KV is like a shared cupboard: every copy opens the same cupboard. The catch is that KV can take up to a minute to show a change everywhere, so `list_notes` says a brand-new note may not appear yet. That is fine for notes. Real business data moves to Postgres in step 5.

## How Claude and ChatGPT use the annotations

- `readOnlyHint: true` (`list_notes`, `get_note`) tells the app the tool only looks, so it can run it without asking.
- `destructiveHint: true` (`delete_note`) tells the app the tool removes something, so it asks the user to approve first.
- `idempotentHint` says calling the tool twice does no extra harm (true for list, get and delete; false for create, because each call makes a new note).
- `openWorldHint: false` says the tools only touch my own store, not the wider internet.

They are hints. The app decides what to do with them, and they are not security. Real permission checks come in step 4.

## Choices I made

- **Four small tools, not one big one.** Reading and writing are separate, so the app can treat them differently.
- **Tight schemas.** Title 1 to 120 characters, text up to 4,000, `kind` from a fixed list, follow-up date as `YYYY-MM-DD`, ids must be UUIDs, `limit` 1 to 50. Bad calls are stopped before my code runs.
- **Descriptions that say when to use each tool** and which tool to use instead ("If you do not know the id, call list_notes first").
- **UUID ids**, which never change, instead of numbers like 1, 2, 3 that shift when a note is deleted.
- **`list_notes` returns summaries, not full text**, so replies stay small. The summary is saved as KV metadata, so the list needs one KV call, not one per note.
- **Errors that say what to do next**, for example "No note has the id … Call list_notes to see the notes that exist", returned with `isError: true` instead of a crash.
- **My own cursor label** (`notes1:`) around KV's cursor, so a made-up cursor gets a clear error instead of an empty page.
- **Note text is returned as data.** A person typed it, so the model should read it, not obey instructions inside it (book lesson 17.7).
- **The KV namespace id is in `wrangler.jsonc`.** It is not a secret: it only works with my Cloudflare login. There are still no secrets in this step.

## What I learned

- The model never reads my code. My tool's name, description and schema are the only "screen" it sees, so writing them well is the real work.
- A schema is like a form with boxes: if the box says "date as YYYY-MM-DD", nobody can write "next Friday".
- A good error is like a good teacher: it says what went wrong and what to try next.
- A Worker forgets everything between requests, so anything that must last goes in a shared store like KV.

## Run it on my computer

```powershell
cd step-02-tool-design
npm install
npm run dev
```

The server runs at `http://localhost:8787/mcp` with a local, empty copy of KV. To look at it, run `npx @modelcontextprotocol/inspector` in a second terminal, choose **Streamable HTTP**, enter `http://localhost:8787/mcp`, then **Connect** and **List Tools**.

## Test it

```powershell
npm run typecheck
npm test
```

## Deploy it

```powershell
npm run deploy
```

The KV namespace was made once with `npx wrangler kv namespace create learn-mcp-step-02-notes`, and its id is in `wrangler.jsonc`.

## Five prompts to check tool choice

Try each in Claude and in ChatGPT, one after another in the same chat. The tool the model should pick is in brackets.

1. "Save a note: I called Ali at Karachi Foods, he wants a price list by Friday 4 December. Follow up on 2026-12-04." (`create_note`, kind `call`, account `Karachi Foods`)
2. "What notes do I have?" (`list_notes`)
3. "Read me the full note about Karachi Foods." (`list_notes` to find the id if needed, then `get_note`)
4. "Add a task note to email Lahore Traders the new catalogue." (`create_note`, kind `task`)
5. "Delete the Lahore Traders note." (`list_notes` if needed, then `delete_note`, and the app should ask me to approve)

## What I checked

- `npm run typecheck`: no errors
- `npm test`: 24 tests passed (see `tests.png`, and `tests-verbose.png` for every test by name). 7 of them (`test/bad-design.test.ts`) put the bad tool and the good tools side by side and prove the problems in `TOOL-DESIGN.md`: no description or annotations, a vague error for the word "create", text-only replies, and numbers that shift after a delete. The other 17 check the tool list and annotations, required fields and the `kind` list, a full create, get, list, delete cycle, the default kind, not-found errors for get and delete, four kinds of bad input, a bad id, a too-big limit, a bad cursor, walking every page, 20 notes created at the same time without mixing up, and a 404 for unknown paths.
- Live (29 Nov 2026), deployed to `learn-mcp-step-02.shoaib76.workers.dev`:
  - **Claude** (`claude.png`): `create_note` twice, `list_notes` showed both, `delete_note` removed "Wants price list on Friday", and `list_notes` then showed only the other note.
  - **ChatGPT** (`chatgpt.png`): `create_note` saved a call note and a task with follow-up date 2026-12-04, `list_notes` showed both, and for "Delete the note" it asked which one first. It asked me to approve the delete (the `destructiveHint` at work), deleted "Call Ali at Karachi Food", and `list_notes` confirmed one note was left.
