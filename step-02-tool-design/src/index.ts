import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created ONCE, when the Worker starts. It holds no request data.
// For each request it calls createServer() to get a fresh McpServer,
// and it answers MCP messages at /mcp (Streamable HTTP).
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }

    // A friendly page for people who open the Worker URL in a browser.
    if (url.pathname === "/") {
      return new Response("learn-mcp step 02 (notes tools) is running. Connect your MCP client to /mcp.\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
