import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Every 2026-07-28 request carries the protocol version and client details in _meta.
// There is no initialize handshake and no session.
const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

type ToolResult = {
  result?: { content: { type: string; text: string }[]; structuredContent?: { greeting?: string } };
};

async function callTool(id: number, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A real HTTP client always sends Host; a test fetch does not, so we add it.
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta: meta } }),
  });
  if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return (await response.json()) as ToolResult;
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

  it("returns a clear error for an unknown time zone", async () => {
    const body = (await callTool(99, "get_time", { timezone: "Mars/Base" })) as {
      result?: { isError?: boolean; content: { text: string }[] };
    };
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content[0]?.text).toContain("not a valid IANA time zone");
  });
});
