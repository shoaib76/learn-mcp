import { exports } from "cloudflare:workers";

// Every 2026-07-28 request carries the protocol version and client details in _meta.
// There is no initialize handshake and no session.
export const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

// The parts of an MCP reply that these tests read.
// any: each method returns a different shape, so the tests read fields by name.
export type McpReply = { result?: Record<string, any>; error?: { code: number; message: string } };

let nextId = 1;

/** The headers every MCP request sends. A real HTTP client always sends Host; a test fetch does not, so we add it. */
export function mcpHeaders(method: string, name?: string): Record<string, string> {
  return {
    host: "localhost",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    ...(name ? { "mcp-name": name } : {}),
  };
}

export function mcpBody(method: string, params: Record<string, unknown>): string {
  return JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: meta } });
}

/** Sends one MCP request to the Worker, the same way Claude or ChatGPT would. */
export async function mcpRequest(method: string, params: Record<string, unknown>, name = mcpNameFor(params)): Promise<McpReply> {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: mcpHeaders(method, name),
    body: mcpBody(method, params),
  });
  if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return (await response.json()) as McpReply;
}

export function callTool(name: string, args: Record<string, unknown>): Promise<McpReply> {
  return mcpRequest("tools/call", { name, arguments: args }, name);
}

export const textOf = (reply: McpReply): string => reply.result?.content?.[0]?.text ?? "";

// The Mcp-Name header must repeat the tool or prompt name, or the resource URI, from the body.
function mcpNameFor(params: Record<string, unknown>): string | undefined {
  if (typeof params.name === "string") return params.name;
  if (typeof params.uri === "string") return params.uri;
  return undefined;
}
