# Bad tool vs good tools

This compares the deliberately bad `notes` tool in [`src/bad-example/bad-notes-tool.ts`](src/bad-example/bad-notes-tool.ts) with the four good tools in [`src/server.ts`](src/server.ts). The bad tool is never put on the live server. It is here only to learn from.

The big idea: **the model never sees our code.** It sees only each tool's name, description, input schema and annotations. So those four things are the whole "user interface" of the server, and the model is the user.

## Side by side

| What the model sees | Bad: `notes` | Good: `list_notes`, `get_note`, `create_note`, `delete_note` |
| --- | --- | --- |
| **Name** | `notes`. Is it for reading? Writing? Both? | A verb and a noun. The name alone tells the model what happens. |
| **Description** | None. The model has to guess from the name. | Says what the tool does, when to use it, and which other tool to use instead (for example "If you do not know the id, call list_notes first"). |
| **Number of jobs** | One tool does four jobs, picked by `action`. | One job per tool. Reading and writing are separate, which the `build-mcp-server` skill says is required. |
| **Inputs** | `action` is any text. The model might send `"create"`, `"new"` or `"save"`, and only `"add"` works. `data` means something different for each action. | Every field is named and described, with limits: title 1 to 120 characters, `kind` from a fixed list (`call`, `meeting`, `email`, `task`, `other`), a date as `YYYY-MM-DD`, an id that must be a UUID, `limit` 1 to 50. A wrong call is stopped before our code runs. |
| **Annotations** | None. The host cannot tell that `del` destroys data, so it cannot warn the user. | Read tools are `readOnlyHint: true`. `delete_note` is `destructiveHint: true`, so Claude and ChatGPT ask the user before running it. |
| **Output** | Plain text like `"ok"` or a comma list. | A short sentence for people, plus `structuredContent` that matches an `outputSchema`, so programs (and the widgets in step 9) can read it. |
| **Errors** | Throws `"bad action"`. The model gets a vague failure and no idea what to try. | Returns `isError: true` with what went wrong and what to do next, for example "No note has the id … Call list_notes to see the notes that exist". |
| **Where data lives** | A variable in the Worker's memory. Cloudflare runs many copies, so a note saved on one copy is missing on the next. | Workers KV, which every copy shares. |
| **Ids** | A position number (`"2"`). Delete note 1 and every number after it moves, so `get 2` now shows a different note. | A UUID that never changes. |

## Why the good version gets called correctly more often

1. **The model picks tools by reading words.** With a clear name and a "use this when…" description, the model matches the user's request ("save this call") to the right tool (`create_note`). With `notes` and no description, it is guessing.
2. **Small tools are easy choices.** Choosing between four tools that each do one thing is easier than filling a free-text `action` with the one secret word that works.
3. **Tight schemas turn mistakes into quick fixes.** If the model sends `kind: "gossip"`, the schema refuses it and lists the allowed values, so the next try is right. The bad tool accepts anything and fails later, or worse, does the wrong thing quietly.
4. **Good errors teach the model.** "Call list_notes to see the ids" is a next step. "bad action" is a dead end.
5. **Annotations protect the user.** Because `delete_note` says it is destructive, the host asks before deleting. The bad tool can delete with no warning.

## How it is checked

The bad tool is not on the live server, so Claude and ChatGPT never see it. Instead, `test/bad-design.test.ts` builds a small bad server and a good server inside the tests and asks both the same things. Run `npm test` to see it prove each row above: the bad tool has no description or annotations, fails on the natural word "create" with a vague error, replies with plain "ok", and lets a note's number change after a delete. The good tools pass every one of those checks.
