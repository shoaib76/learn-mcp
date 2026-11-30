import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Every 2026-07-28 request carries the protocol version and client details in _meta.
// There is no initialize handshake and no session.
const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

type Tool = {
  name: string;
  description?: string;
  inputSchema: { required?: string[]; properties?: Record<string, { enum?: string[] }> };
  outputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
};

// The parts of an MCP reply that these tests read.
type McpReply = {
  result?: {
    isError?: boolean;
    content?: { type: string; text: string }[];
    // any: each tool returns a different shape, so the tests read fields by name.
    structuredContent?: Record<string, any>;
    tools?: Tool[];
  };
};

let nextId = 1;

// Sends one MCP request to the Worker, the same way Claude or ChatGPT would.
async function mcpRequest(method: string, params: Record<string, unknown>, toolName?: string): Promise<McpReply> {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A real HTTP client always sends Host; a test fetch does not, so we add it.
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(toolName ? { "mcp-name": toolName } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: meta } }),
  });
  if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return (await response.json()) as McpReply;
}

function callTool(name: string, args: Record<string, unknown>): Promise<McpReply> {
  return mcpRequest("tools/call", { name, arguments: args }, name);
}

const textOf = (reply: McpReply) => reply.result?.content?.[0]?.text ?? "";

async function listTools(): Promise<Tool[]> {
  return (await mcpRequest("tools/list", {})).result?.tools ?? [];
}

describe("tool list", () => {
  it("offers exactly the four notes tools, each with a description and an output schema", async () => {
    const tools = await listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);
    for (const tool of tools) {
      expect(tool.description?.length).toBeGreaterThan(60);
      expect(tool.outputSchema).toBeDefined();
    }
  });

  it("marks the read tools read-only and only delete_note destructive", async () => {
    const byName = Object.fromEntries((await listTools()).map((t) => [t.name, t.annotations]));
    expect(byName.list_notes?.readOnlyHint).toBe(true);
    expect(byName.get_note?.readOnlyHint).toBe(true);
    expect(byName.create_note?.readOnlyHint).toBe(false);
    expect(byName.create_note?.destructiveHint).toBe(false);
    expect(byName.delete_note?.readOnlyHint).toBe(false);
    expect(byName.delete_note?.destructiveHint).toBe(true);
  });

  it("requires the right fields and limits kind to a fixed list", async () => {
    const tools = await listTools();
    const create = tools.find((t) => t.name === "create_note");
    expect(create?.inputSchema.required?.sort()).toEqual(["body", "title"]);
    expect(create?.inputSchema.properties?.kind?.enum).toEqual(["call", "meeting", "email", "task", "other"]);
    expect(tools.find((t) => t.name === "get_note")?.inputSchema.required).toEqual(["id"]);
    expect(tools.find((t) => t.name === "delete_note")?.inputSchema.required).toEqual(["id"]);
    expect(tools.find((t) => t.name === "list_notes")?.inputSchema.required ?? []).toEqual([]);
  });
});

describe("a note's life: create, read, list, delete", () => {
  it("creates a note, reads it back, finds it in the list, deletes it, then cannot find it", async () => {
    const created = await callTool("create_note", {
      title: "Call with Ali at Karachi Foods",
      body: "Wants a price list on Friday.",
      kind: "call",
      account: "Karachi Foods",
      followUpOn: "2026-12-04",
    });
    expect(created.result?.isError).toBeUndefined();
    const id = created.result?.structuredContent?.id as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(textOf(created)).toContain(id);

    const got = await callTool("get_note", { id });
    expect(got.result?.structuredContent?.body).toBe("Wants a price list on Friday.");
    expect(got.result?.structuredContent?.account).toBe("Karachi Foods");

    const listed = await callTool("list_notes", { limit: 50 });
    const notes = listed.result?.structuredContent?.notes as { id: string }[];
    expect(notes.map((n) => n.id)).toContain(id);
    // The list shows summaries only, to keep replies small.
    expect(notes[0]).not.toHaveProperty("body");

    const deleted = await callTool("delete_note", { id });
    expect(deleted.result?.structuredContent).toEqual({ id, deleted: true });

    const gone = await callTool("get_note", { id });
    expect(gone.result?.isError).toBe(true);
  });

  it('uses kind "other" when none is given', async () => {
    const created = await callTool("create_note", { title: "Misc", body: "Something to remember." });
    expect(created.result?.structuredContent?.kind).toBe("other");
  });
});

describe("clear, recoverable errors", () => {
  it("tells the model to call list_notes when a note id does not exist", async () => {
    const reply = await callTool("get_note", { id: crypto.randomUUID() });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("list_notes");
  });

  it("refuses to delete a note that does not exist", async () => {
    const reply = await callTool("delete_note", { id: crypto.randomUUID() });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("list_notes");
  });

  it.each([
    ["an empty title", { title: "   ", body: "x" }],
    ["a title that is too long", { title: "x".repeat(121), body: "x" }],
    ["an unknown kind", { title: "t", body: "b", kind: "gossip" }],
    ["a badly written date", { title: "t", body: "b", followUpOn: "next Friday" }],
  ])("refuses to create a note with %s", async (_label, args) => {
    const reply = await callTool("create_note", args);
    expect(reply.result?.isError).toBe(true);
  });

  it("refuses an id that is not a note id", async () => {
    const reply = await callTool("get_note", { id: "note-1" });
    expect(reply.result?.isError).toBe(true);
  });

  it("refuses a list limit above 50", async () => {
    const reply = await callTool("list_notes", { limit: 500 });
    expect(reply.result?.isError).toBe(true);
  });

  it("explains how to recover from a bad cursor", async () => {
    const reply = await callTool("list_notes", { cursor: "not-a-real-cursor" });
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("without a cursor");
  });
});

describe("pages", () => {
  it("walks every page with nextCursor and sees each note once", async () => {
    const made: string[] = [];
    for (let i = 0; i < 5; i++) {
      const reply = await callTool("create_note", { title: `Page test ${i}`, body: "b" });
      made.push(reply.result?.structuredContent?.id as string);
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const reply = await callTool("list_notes", { limit: 2, ...(cursor ? { cursor } : {}) });
      const page = reply.result?.structuredContent as { notes: { id: string }[]; nextCursor?: string };
      expect(page.notes.length).toBeLessThanOrEqual(2);
      seen.push(...page.notes.map((n) => n.id));
      cursor = page.nextCursor;
    } while (cursor);

    for (const id of made) expect(seen).toContain(id);
    expect(new Set(seen).size).toBe(seen.length);
  });
});

describe("stateless server", () => {
  it("handles 20 create_note calls at once, each saving its own note", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Concurrent note ${i + 1}`);
    const replies = await Promise.all(titles.map((title) => callTool("create_note", { title, body: `Body of ${title}` })));

    // Read every note back by its id: each must hold its own title and body, nothing mixed up.
    const ids = replies.map((r) => r.result?.structuredContent?.id as string);
    expect(new Set(ids).size).toBe(20);
    const notes = await Promise.all(ids.map((id) => callTool("get_note", { id })));
    notes.forEach((reply, i) => {
      expect(reply.result?.structuredContent?.title).toBe(titles[i]);
      expect(reply.result?.structuredContent?.body).toBe(`Body of ${titles[i]}`);
    });
  });
});

describe("other paths", () => {
  it("returns 404 for a path that is not / or /mcp", async () => {
    const response = await exports.default.fetch("http://localhost/something-else");
    expect(response.status).toBe(404);
  });
});
