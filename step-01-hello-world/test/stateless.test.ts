import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Every 2026-07-28 request carries the protocol version and client details in _meta.
// There is no initialize handshake and no session.
const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

// The parts of an MCP reply that these tests read.
type McpReply = {
  result?: {
    isError?: boolean;
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, string>;
    tools?: {
      name: string;
      description?: string;
      inputSchema: { required?: string[] };
      annotations?: { readOnlyHint?: boolean };
    }[];
  };
};

// Sends one MCP request to the Worker, the same way Claude or ChatGPT would.
async function mcpRequest(id: number, method: string, params: Record<string, unknown>, toolName?: string): Promise<McpReply> {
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
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: meta } }),
  });
  if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return (await response.json()) as McpReply;
}

function callTool(id: number, name: string, args: Record<string, unknown>): Promise<McpReply> {
  return mcpRequest(id, "tools/call", { name, arguments: args }, name);
}

describe("stateless MCP server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Person${i + 1}`);

    // Send all 20 at the same time, so they overlap inside the Worker.
    const results = await Promise.all(names.map((name, i) => callTool(i + 1, "greet", { name })));

    results.forEach((body, i) => {
      const greeting = body.result?.structuredContent?.greeting ?? "";
      // Each answer must contain its own name, and no other person's name.
      expect(greeting).toContain(`${names[i]}!`);
      for (const other of names) {
        if (other !== names[i]) expect(greeting).not.toContain(`${other}!`);
      }
    });
  });
});

describe("tools", () => {
  it("lists exactly greet and get_time, read-only, with descriptions", async () => {
    const body = await mcpRequest(1, "tools/list", {});
    const tools = body.result?.tools ?? [];

    expect(tools.map((t) => t.name).sort()).toEqual(["get_time", "greet"]);
    for (const tool of tools) {
      expect(tool.description?.length).toBeGreaterThan(20);
      expect(tool.annotations?.readOnlyHint).toBe(true);
    }
    // greet needs a name; get_time's time zone is optional.
    expect(tools.find((t) => t.name === "greet")?.inputSchema.required).toEqual(["name"]);
    expect(tools.find((t) => t.name === "get_time")?.inputSchema.required ?? []).toEqual([]);
  });

  it("refuses an empty name instead of greeting nobody", async () => {
    const body = await callTool(2, "greet", { name: "   " });
    expect(body.result?.isError).toBe(true);
  });

  it("gives the time in UTC when no time zone is passed", async () => {
    const body = await callTool(3, "get_time", {});
    expect(body.result?.isError).toBeUndefined();
    expect(body.result?.structuredContent?.timezone).toBe("UTC");
  });

  it("gives the time in the time zone that was asked for", async () => {
    const body = await callTool(4, "get_time", { timezone: "Asia/Karachi" });
    expect(body.result?.structuredContent?.timezone).toBe("Asia/Karachi");
    expect(body.result?.content?.[0]?.text).toContain("Asia/Karachi");
  });

  it("returns a clear error for an unknown time zone", async () => {
    const body = await callTool(5, "get_time", { timezone: "Mars/Base" });
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain("not a valid IANA time zone");
  });
});

describe("other paths", () => {
  it("returns 404 for a path that is not / or /mcp", async () => {
    const response = await exports.default.fetch("http://localhost/something-else");
    expect(response.status).toBe(404);
  });
});
