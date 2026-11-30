import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { registerBadNotesTool } from "../src/bad-example/bad-notes-tool";
import { createServer } from "../src/server";

// The bad tool is never on the live server, so these tests build two small
// test servers side by side, one bad and one good, and ask both the same things.
// They prove the problems listed in TOOL-DESIGN.md are real, not just opinions.

const badHandler = createMcpHandler(
  () => {
    const server = new McpServer({ name: "bad-example", version: "1.0.0" });
    registerBadNotesTool(server);
    return server;
  },
  { route: "/mcp" },
);
const goodHandler = createMcpHandler(createServer, { route: "/mcp" });

const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

type Reply = {
  result?: {
    isError?: boolean;
    content?: { text: string }[];
    structuredContent?: unknown;
    tools?: { name: string; description?: string; annotations?: Record<string, boolean> }[];
  };
};

let nextId = 1;

async function send(handler: typeof badHandler, method: string, params: Record<string, unknown>, toolName?: string): Promise<Reply> {
  const request = new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(toolName ? { "mcp-name": toolName } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: meta } }),
  });
  const response = await handler(request, env, createExecutionContext());
  return (await response.json()) as Reply;
}

const call = (handler: typeof badHandler, name: string, args: Record<string, unknown>) =>
  send(handler, "tools/call", { name, arguments: args }, name);

describe("bad tool vs good tools", () => {
  it("bad: no description and no annotations, so the model and the host must guess", async () => {
    const [bad] = (await send(badHandler, "tools/list", {})).result?.tools ?? [];
    expect(bad?.name).toBe("notes");
    expect(bad?.description).toBeUndefined();
    expect(bad?.annotations).toBeUndefined();
  });

  it("good: every tool has a description and says whether it is read-only or destructive", async () => {
    const tools = (await send(goodHandler, "tools/list", {})).result?.tools ?? [];
    for (const tool of tools) {
      expect(tool.description).toBeTruthy();
      expect(tool.annotations?.readOnlyHint).toBeDefined();
    }
  });

  it('bad: a natural word like "create" fails with a vague error that gives no next step', async () => {
    const reply = await call(badHandler, "notes", { action: "create", data: "Call Ali" });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).not.toContain("add");
  });

  it("good: a mistake is refused with a message that names what is allowed", async () => {
    const reply = await call(goodHandler, "create_note", { title: "Call Ali", body: "b", kind: "gossip" });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toContain("call");
  });

  it("bad: replies are plain text only, with no structured data", async () => {
    const reply = await call(badHandler, "notes", { action: "add", data: "Call Ali" });
    expect(reply.result?.content?.[0]?.text).toBe("ok");
    expect(reply.result?.structuredContent).toBeUndefined();
  });

  it("good: replies carry structured data a program can read", async () => {
    const reply = await call(goodHandler, "create_note", { title: "Call Ali", body: "Wants a price list." });
    expect(reply.result?.structuredContent).toMatchObject({ title: "Call Ali" });
  });

  it("bad: deleting one note shifts the numbers, so 'note 0' quietly becomes a different note", async () => {
    await call(badHandler, "notes", { action: "add", data: "First" });
    await call(badHandler, "notes", { action: "add", data: "Second" });
    const listed = (await call(badHandler, "notes", { action: "list" })).result?.content?.[0]?.text ?? "";
    const firstIndex = listed.split(",").indexOf("First");
    await call(badHandler, "notes", { action: "del", data: String(firstIndex) });
    const sameNumber = await call(badHandler, "notes", { action: "get", data: String(firstIndex) });
    // The same number now points at a different note. With UUIDs this cannot happen.
    expect(sameNumber.result?.content?.[0]?.text).not.toBe("First");
  });
});
