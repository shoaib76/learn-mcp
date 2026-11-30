import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created ONCE, when the Worker starts. It holds no request data.
// For each request it calls createServer() to get a fresh McpServer,
// and it answers MCP messages at /mcp (Streamable HTTP).
//
// We hand createServer() the handler's `notify` controls, so a tool can say
// "the list of resources changed" after it creates or deletes a note.
// The arrow function is only run when a request arrives, by which time
// mcpHandler exists, so it is safe to point at it here.
const mcpHandler = createMcpHandler(() => createServer({ notify: mcpHandler.notify }), { route: "/mcp" });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }

    // A friendly page for people who open the Worker URL in a browser.
    if (url.pathname === "/") {
      return new Response(
        "learn-mcp step 03 (notes tools, note resources and a summary prompt) is running. Connect your MCP client to /mcp.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
