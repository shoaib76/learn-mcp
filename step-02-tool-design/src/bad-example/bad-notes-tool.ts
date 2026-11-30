/**
 * ⚠️ A DELIBERATELY BAD tool, kept only to compare with the good ones in server.ts.
 * It is NOT registered on the live server: nothing imports this file at run time.
 * See TOOL-DESIGN.md in this step's folder for the side-by-side comparison.
 *
 * Every line below breaks a rule on purpose:
 * - a vague name ("notes") that says nothing about what it does
 * - no title and no description, so the model must guess
 * - one tool that reads, writes AND deletes, chosen by a free-text "action"
 * - loose inputs: any string for the action, any string for the data, no limits
 * - no annotations, so the host cannot tell the delete path is dangerous
 * - text only, no structured content
 * - it throws on bad input, so the model gets an opaque failure
 * - it keeps notes in memory, which vanish when another copy answers
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// BAD: state in the Worker's memory. Another copy of the Worker has a different array.
const notes: string[] = [];

export function registerBadNotesTool(server: McpServer): void {
  server.registerTool(
    "notes",
    {
      inputSchema: z.object({
        action: z.string(),
        data: z.string().optional(),
      }),
    },
    async ({ action, data }) => {
      if (action === "add") {
        notes.push(data ?? "");
        return { content: [{ type: "text", text: "ok" }] };
      }
      if (action === "get") {
        return { content: [{ type: "text", text: notes[Number(data)] ?? "" }] };
      }
      if (action === "del") {
        notes.splice(Number(data), 1);
        return { content: [{ type: "text", text: "ok" }] };
      }
      if (action === "list") {
        return { content: [{ type: "text", text: notes.join(",") }] };
      }
      // BAD: throws, so the model only sees a generic error with no hint what to do.
      throw new Error("bad action");
    },
  );
}
