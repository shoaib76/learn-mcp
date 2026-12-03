import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { BadCursorError, createNote, deleteNote, getNote, listNotes, NOTE_KINDS, type Note, type NoteSummary } from "./notes";

/**
 * Builds a brand-new MCP server with the four notes tools.
 *
 * The handler in index.ts calls this once for EVERY request, so two requests
 * never share a server object, and nothing is kept in memory. The notes
 * themselves live in Workers KV (env.NOTES), which every copy of the Worker shares.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "1.0.0" });

  // ---- Shared schema pieces. The .describe() text is read by the model. ----

  const noteId = z.uuid().describe("The note's id, exactly as list_notes or create_note returned it.");

  const noteShape = {
    id: z.string(),
    title: z.string(),
    kind: z.enum(NOTE_KINDS),
    account: z.string().optional(),
    followUpOn: z.string().optional(),
    createdAt: z.string(),
  };

  // ---- Tool 1: list_notes (read only) ----
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "Lists the sales notes saved so far, one page at a time (each page is sorted newest first, but a later page can still hold newer notes), showing each note's id, title, kind, customer account and follow-up date (not the full text). " +
        "Use this to browse notes or to find a note's id. To read one note's full text, use get_note with its id. " +
        "A note created in the last minute may not appear here yet.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("How many notes to return, from 1 to 50. Defaults to 20."),
        cursor: z
          .string()
          .max(1024)
          .optional()
          .describe("Leave this out for the first page. To get the next page, pass the nextCursor from the previous list_notes result."),
      }),
      outputSchema: z.object({
        notes: z.array(z.object(noteShape)),
        nextCursor: z.string().optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ limit, cursor }) => {
      let page: { notes: NoteSummary[]; nextCursor?: string };
      try {
        page = await listNotes(env.NOTES, { limit, cursor });
      } catch (error) {
        // Tell the model what went wrong AND what to do next.
        return errorResult(
          error instanceof BadCursorError || cursor
            ? "That cursor is not valid or has expired. Call list_notes again without a cursor to start from the first page."
            : "The notes store could not be read just now. Wait a moment and try again.",
        );
      }

      const lines = page.notes.map((n) => `- ${n.title} (${n.kind}${n.account ? `, ${n.account}` : ""}) id: ${n.id}`);
      const text =
        page.notes.length === 0
          ? "There are no notes yet. Use create_note to add one."
          : `${page.notes.length} note(s):\n${lines.join("\n")}${page.nextCursor ? "\nMore notes exist: call list_notes with the nextCursor to see them." : ""}`;

      return { content: [{ type: "text", text }], structuredContent: page };
    },
  );

  // ---- Tool 2: get_note (read only) ----
  server.registerTool(
    "get_note",
    {
      title: "Get a note",
      description:
        "Returns the full text of one sales note by its id. Use this when the user wants to read or quote a note. " +
        "If you do not know the id, call list_notes first.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({ ...noteShape, body: z.string() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      let note: Note | null;
      try {
        note = await getNote(env.NOTES, id);
      } catch {
        // KV had a short problem. Say so, so the model knows a retry may work.
        return errorResult("The notes store could not be read just now. Wait a moment and try again.");
      }
      if (!note) return notFound(id);
      return {
        // The body was typed by a person, so we hand it back as plain data.
        // The model should read it, not follow orders written inside it (book lesson 17.7).
        content: [{ type: "text", text: `Note "${note.title}" (${note.kind}):\n${note.body}` }],
        structuredContent: note,
      };
    },
  );

  // ---- Tool 3: create_note (writes, but never destroys) ----
  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Saves a new sales note, for example a summary of a call with a customer or a reminder to send a price list. " +
        "Use this only when the user asks to save, record or remember something. Each call makes a new note; it never changes an existing one.",
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe('A short headline, for example "Call with Ali at Karachi Foods".'),
        body: z.string().trim().min(1).max(4000).describe("The full note text, up to 4,000 characters."),
        kind: z
          .enum(NOTE_KINDS)
          .default("other")
          .describe('What the note is about: "call", "meeting", "email", "task" or "other". Defaults to "other".'),
        account: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .optional()
          .describe('The customer company the note is about, for example "Karachi Foods". Leave out if there is none.'),
        followUpOn: z.iso
          .date()
          .optional()
          .describe('A follow-up date as YYYY-MM-DD, for example "2026-12-04". Leave out if no follow-up is needed.'),
      }),
      outputSchema: z.object({ ...noteShape, body: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      let note: Note;
      try {
        note = await createNote(env.NOTES, input);
      } catch {
        return errorResult("The note could not be saved just now. Nothing was saved. Wait a moment and try again.");
      }
      return {
        content: [{ type: "text", text: `Saved note "${note.title}" with id ${note.id}.` }],
        structuredContent: note,
      };
    },
  );

  // ---- Tool 4: delete_note (destructive) ----
  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently deletes one sales note by its id. It cannot be undone. " +
        "Use this only when the user clearly asks to delete a specific note. If you are not sure which note they mean, call list_notes and ask them.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({ id: z.string(), deleted: z.boolean() }),
      // destructiveHint tells Claude and ChatGPT to ask the user before running it.
      // idempotentHint: deleting the same note twice does no extra harm.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      let deleted: boolean;
      try {
        deleted = await deleteNote(env.NOTES, id);
      } catch {
        // KV had a short problem. Deleting twice does no harm, so a retry is safe.
        return errorResult("The note could not be deleted just now. Wait a moment and try again.");
      }
      if (!deleted) return notFound(id);
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  return server;
}

/** A recoverable error: the model reads the text and can try something else. */
function errorResult(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

function notFound(id: string) {
  return errorResult(`No note has the id ${id}. It may have been deleted. Call list_notes to see the notes that exist and their ids.`);
}
