/**
 * The notes store. All reading and writing of Workers KV happens here, so the
 * tools in server.ts stay short and only talk about what the model needs.
 *
 * Why KV and not a variable in memory? Cloudflare runs many copies of this
 * Worker in many places, and may start or stop a copy at any time. A note kept
 * in one copy's memory would be missing when the next call lands on another
 * copy, and gone for good when that copy stops. KV is shared by every copy.
 */

/** The kinds of note a sales rep writes. A short fixed list helps the model pick one. */
export const NOTE_KINDS = ["call", "meeting", "email", "task", "other"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

export type Note = {
  id: string;
  title: string;
  body: string;
  kind: NoteKind;
  account?: string;
  followUpOn?: string;
  createdAt: string;
};

/** The short form of a note shown by list_notes (no body, to keep replies small). */
export type NoteSummary = Omit<Note, "body">;

export type NewNote = Omit<Note, "id" | "createdAt">;

/**
 * Whose notes we are working with. It always comes from the verified access
 * token (see identity.ts), never from a tool argument, so nobody can ask for
 * another person's notes by typing their ID.
 */
export type Owner = { orgId: string; userId: string };

// Every note is stored under "org:<orgId>:user:<userId>:note:<id>".
// The company comes first, so one company's keys never mix with another's,
// and listing by this prefix can only ever return this user's own notes.
function prefixFor(owner: Owner): string {
  return `org:${owner.orgId}:user:${owner.userId}:note:`;
}

function keyFor(owner: Owner, id: string): string {
  return `${prefixFor(owner)}${id}`;
}

/** Saves a new note and returns it with its new id and creation time. */
export async function createNote(kv: KVNamespace, owner: Owner, input: NewNote): Promise<Note> {
  const note: Note = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), ...input };
  // The summary goes in KV "metadata" too, so list_notes can show titles without
  // reading every note one by one. Metadata must stay under 1,024 bytes, which
  // the length limits in the tool schemas guarantee.
  const summary: NoteSummary = {
    id: note.id,
    title: note.title,
    kind: note.kind,
    account: note.account,
    followUpOn: note.followUpOn,
    createdAt: note.createdAt,
  };
  await kv.put(keyFor(owner, note.id), JSON.stringify(note), { metadata: summary });
  return note;
}

/** Returns the note, or null if there is no note with this id. */
export async function getNote(kv: KVNamespace, owner: Owner, id: string): Promise<Note | null> {
  // Another user's note has a different key, so it is simply "not found" here.
  return kv.get<Note>(keyFor(owner, id), "json");
}

/**
 * Returns one page of note summaries. KV hands back a cursor when there are
 * more notes; the model passes it back to get the next page.
 */
export async function listNotes(
  kv: KVNamespace,
  owner: Owner,
  options: { limit: number; cursor?: string },
): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
  const page = await kv.list<NoteSummary>({ prefix: prefixFor(owner), limit: options.limit, cursor: unwrapCursor(options.cursor) });
  const notes = page.keys
    .map((key) => key.metadata)
    .filter((meta): meta is NoteSummary => meta !== undefined && meta !== null)
    // Newest first inside the page, because reps usually want their latest notes.
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { notes, nextCursor: page.list_complete ? undefined : wrapCursor(page.cursor) };
}

/** Thrown when list_notes gets a cursor that this server did not hand out. */
export class BadCursorError extends Error {}

// We wrap KV's cursor in our own label ("notes1:") before giving it to the model.
// Then a cursor the model made up, or copied wrongly, is caught here with a clear
// error, instead of being passed to KV, which may fail or quietly return nothing.
const CURSOR_LABEL = "notes1:";

function wrapCursor(kvCursor: string): string {
  return CURSOR_LABEL + kvCursor;
}

function unwrapCursor(cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined;
  if (!cursor.startsWith(CURSOR_LABEL) || cursor.length === CURSOR_LABEL.length) throw new BadCursorError();
  return cursor.slice(CURSOR_LABEL.length);
}

/** Deletes a note. Returns false if there was no note with this id. */
export async function deleteNote(kv: KVNamespace, owner: Owner, id: string): Promise<boolean> {
  const existing = await kv.get(keyFor(owner, id));
  if (existing === null) return false;
  await kv.delete(keyFor(owner, id));
  return true;
}
