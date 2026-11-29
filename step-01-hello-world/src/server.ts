import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Builds a brand-new MCP server with our tools.
 *
 * The handler in index.ts calls this once for EVERY request, so two requests
 * never share a server object. That is what keeps the Worker stateless: any
 * copy of the Worker, anywhere in the world, can answer any request.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "1.0.0",
  });

  // Tool 1: greet. The description and schema are read by the model, so they
  // say clearly what the tool does and what to pass.
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Returns a short, friendly greeting for one person. Use this when the user asks you to greet or say hello to someone by name.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The name of the person to greet, for example \"Ayesha\"."),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's first MCP server.`;
      // Return a short text for the chat AND structured data for programs.
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  // Tool 2: get_time. Having two tools lets you watch the model choose.
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time. Pass an IANA time zone such as \"Asia/Karachi\" or \"America/New_York\" to get local time; leave it out to get UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .max(64)
          .optional()
          .describe("Optional IANA time zone name, for example \"Europe/London\". Defaults to UTC."),
      }),
      outputSchema: z.object({
        timezone: z.string(),
        localTime: z.string(),
        iso: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();

      let localTime: string;
      try {
        localTime = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // A clear, recoverable error: the model can read it and try again.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a valid IANA time zone. Try a name like "Asia/Karachi" or "UTC".`,
            },
          ],
        };
      }

      const result = { timezone: zone, localTime, iso: now.toISOString() };
      return {
        content: [{ type: "text", text: `It is ${localTime} (${zone}).` }],
        structuredContent: result,
      };
    },
  );

  return server;
}
