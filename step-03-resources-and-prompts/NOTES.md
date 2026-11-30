# Step 03 notes

**Live MCP URL:** https://learn-mcp-step-03.shoaib76.workers.dev/mcp

**Done when:** a Stockroom rep can attach a note to a chat on purpose (a resource), a manager can pick "Summarize my notes" from a menu (a prompt), and the four notes tools from step 2 still work.

## What I built

My step 2 notes server, now with all three MCP primitives. The same notes in Workers KV can be reached three ways:

| Primitive | Name | Who picks it | What it does |
| --- | --- | --- | --- |
| Tools | `list_notes`, `get_note`, `create_note`, `delete_note` | the **model** | Same as step 2. `create_note` and `delete_note` now also send a "resource list changed" notification. |
| Resource template | `note://{id}` | the **app or the user** | Every note is a resource. `resources/list` shows up to 100 notes (title, plus a line like `call · Karachi Foods · follow up 2026-12-04`). `resources/read` returns the whole note as Markdown. |
| Prompt | `summarize_notes` (optional `tag`) | the **user** | Writes a ready-made request: "summarize my notes from the last 7 days", grouped by customer, with open follow-ups and next steps. `tag` keeps only notes of one kind (`call`, `meeting`...) or one customer account. |

A simple way to remember it: **tools are verbs the model uses, resources are documents the user attaches, prompts are buttons the user presses.**

## What is here

| File | What it does |
| --- | --- |
| `src/index.ts` | The Worker. Creates the MCP handler once, and gives the server the handler's `notify` controls. |
| `src/server.ts` | `createServer()` builds a new server for every request: four tools, the `note://{id}` resource template and the `summarize_notes` prompt. |
| `src/notes.ts` | All the KV reading and writing (unchanged from step 2). |
| `test/helpers.ts` | Sends MCP requests to the Worker, the way Claude or ChatGPT would. |
| `test/notes.test.ts` | The 17 tool tests from step 2. |
| `test/resources-and-prompts.test.ts` | 14 new tests (see "What I checked"). |
| `claude.png`, `chatgpt.png` | The `summarize_notes` prompt run in Claude, and the same request typed in ChatGPT. |
| `wrangler.jsonc` | Worker name `learn-mcp-step-03` and its own `NOTES` KV namespace. |

## The "list changed" notification

When `create_note` or `delete_note` runs, the server calls `notify.resourcesChanged()`. This sends `notifications/resources/list_changed` to clients that are listening, so they know to ask for `resources/list` again.

**Who hears it?** Only a client that has an open `subscriptions/listen` stream on **the same handler**. In the 2026-07-28 spec there are no sessions, so a client that wants news opens one long-lived `subscriptions/listen` request and keeps it open. The handler keeps a small list of those open streams **in the memory of one copy of the Worker**. A notification only goes to streams in that list.

On Cloudflare this reaches even less than you might think. I found this while testing:

- Cloudflare runs many copies of my Worker. The listen stream may be open on one copy while `create_note` runs on another copy, which has an empty list.
- Even on the same copy, Workers do not let one request write into a stream that belongs to a different request. My test got the error "Cannot perform I/O on behalf of a different request". So in practice, the notification sent from the `create_note` request does not reach the listen stream.

**Why that is fine for this step:**

- The notification is only a hint ("please refresh"). Nothing breaks without it: apps ask for `resources/list` again when you open their attach menu, so a new note still shows up.
- The server stays stateless. Nothing important is kept in memory.
- Delivering events properly needs one shared place that holds the open streams. That is a **Durable Object** (step 11) and the **Events** step (step 15).

So my tests check the parts I control: the server says `listChanged: true`, it accepts a `subscriptions/listen` stream and acknowledges it, and the tools call `resourcesChanged()` after a create or a delete (and not after a read, or after deleting a note that was already gone).

## Why MCP prompts are rarely used today, and how skills differ

Prompts are still in the MCP spec and are not deprecated, but few servers use them, because:

- **The user must find and pick them.** Most people never open the menu where prompts live, so a prompt that nobody picks does nothing.
- **Clients show them differently, or not at all.** Claude shows them in a menu; other clients may show nothing. You cannot count on them.
- **They are a one-time message.** A prompt drops some text into the chat at the start. It cannot load more detail later, and the model cannot decide to use it by itself.

A **skill served over MCP** (step 10) does the same job better:

| | Prompt | Skill over MCP |
| --- | --- | --- |
| Who picks it | The user, from a menu | The **model**, when the task needs it (the user can still ask for it) |
| When it loads | Once, when the user picks it | Only the short name and description at first; the full steps are read (`skill://`, with `resources/read`) only when needed |
| Across clients | Depends on each client's menu | Built on resources and tools, which more clients support |
| Can carry | One message | Steps, examples, reference files and scripts |

So I kept the prompt small: it only writes the request and tells the model to use `list_notes`, `get_note` and attached `note://` resources. The real know-how stays in the tools now, and moves to a skill in step 10.

## Tool, resource or prompt? A review of every feature

| Feature | Is now | Why | Should it move? |
| --- | --- | --- | --- |
| List notes | tool `list_notes` | The model needs it to find ids and browse, with pages (cursor). | Stay. Also offered as `resources/list` for the attach menu. |
| Read one note | tool `get_note` **and** resource `note://{id}` | The tool lets the model fetch a note when it decides to. The resource lets the user attach a note on purpose. | Keep both. They read the same KV data, so they never disagree (a test checks this). |
| Create a note | tool `create_note` | It changes data. Resources are read-only, and prompts do nothing by themselves. | Stay a tool. |
| Delete a note | tool `delete_note` (destructive) | It changes data, and the app must ask the user first. | Stay a tool. Step 16 adds a proper confirmation. |
| Summarize this week | prompt `summarize_notes` | A task the user repeats, started by the user. | Move to a **skill** in step 10, so the model can use it without the user finding a menu. |
| Note kinds (`call`, `meeting`...) | part of the tool schemas | A short fixed list, already in each schema, where the model sees it. | Stay. A `notes://kinds` resource would add nothing. |

## How to test it

### claude.ai and Claude Desktop

1. **Settings** → **Connectors** → **Add custom connector**. Name: `Stockroom step 03`. URL: the live URL at the top of this file.
2. Start a new chat. Ask: "Save a note: call with Ali at Karachi Foods, he wants a price list, follow up on 2026-12-04." (This uses the `create_note` tool.)
3. **Attach a note as a resource:** click the **+** button under the message box, choose **Stockroom step 03**, and pick the note by its title. It is added to the chat as an attachment. Then ask "What does this note say?"
4. **Run the prompt:** click **+** again, choose **Stockroom step 03**, then **Summarize my notes**. Type a tag (for example `Karachi Foods`) or leave it empty, and send.

### ChatGPT

1. **Settings** → **Apps** (or **Plugins**) → turn on developer mode, then add a custom MCP server with the same URL and name.
2. Tools work as in step 2. Check whether ChatGPT shows note resources or the prompt anywhere, and write what you see in "ChatGPT today" below.

### MCP Inspector (if a client does not show resources or prompts)

1. In PowerShell, run `npx @modelcontextprotocol/inspector`. A page opens in your browser.
2. Choose **Streamable HTTP**, paste the live URL, and click **Connect**.
3. **Resources** tab: click **List Resources**, then click a `note://...` row to read it. **Resource Templates** shows `note://{id}`.
4. **Prompts** tab: click **List Prompts**, pick `summarize_notes`, type a tag, and click **Get Prompt** to see the message it writes.

## ChatGPT today

Tested on 2026-11-30. ChatGPT connected to `Stockroom step 03` and used the **tools** well, but it showed **no picker for resources or prompts**. The only way to point at the server was to @-mention the app. So in ChatGPT I typed "Summarize my notes" myself, and the model did the job with `list_notes` and `get_note` (see `chatgpt.png`). This is the clearest proof that prompts depend on each client: the same request works everywhere only when the model can reach it through tools, which is why step 10 uses skills.

In Claude, the `summarize_notes` prompt appeared in the **+** menu, opened a small form for `tag`, and ran (see `claude.png`).

## What I learned from testing in real clients

In Claude the summary said: "this server doesn't show the date a note was made, so I couldn't check the 7-day limit". The date WAS in `structuredContent`, but the model only read the short **text** of `list_notes`, which had no dates. I fixed it: the text of `list_notes` now shows each note's kind, customer, follow-up date and saved date, and `get_note` returns the same Markdown as the `note://` resource. A test checks this. Lesson: put every fact the model needs in the text, not only in `structuredContent`.

## What I checked

`npm test` runs 31 tests inside the real Workers runtime. `npm run typecheck` passes.

New in step 3 (14 tests):

- The server says it has tools, resources and prompts, and that the resource and prompt lists can change.
- There is one resource template, `note://{id}`, with Markdown content.
- A new note appears in `resources/list` with its title and a short description.
- `resources/read` returns the full note text, and it matches what `get_note` returns.
- Reading a note that does not exist, or a made-up id, returns "not found".
- A deleted note disappears from `resources/list`.
- `summarize_notes` is listed with one optional argument, `tag`.
- Without a tag it asks for all notes, names `list_notes`, `get_note` and `note://`, and includes today's date. With a tag it asks only for that tag. A tag over 120 characters is refused.
- A `subscriptions/listen` stream is accepted and acknowledged.
- `create_note` and `delete_note` call `resourcesChanged()`; reading, or deleting a note that is already gone, does not.
- The text of `list_notes` and `get_note` shows the saved date and follow-up date.

The 17 tool tests from step 2 still pass.
