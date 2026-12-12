/**
 * Traces (step 17): named spans around the slow or risky parts of a request.
 *
 * Cloudflare already traces each request, each fetch and each binding call by itself
 * (observability.traces in cloudflare.config.ts). These spans add OUR names on top, so a trace reads
 * "tool list_orders > db.transaction > ..." instead of a list of anonymous calls:
 *   tool <name>          every tool call (guard.ts)
 *   method <name>        every events/... and tasks/... request (guard.ts)
 *   db.transaction       every Postgres transaction (tenant.ts)
 *   queue.send           every message put on a queue (event-queue.ts, import-tools.ts)
 *   workflow.create      every report Workflow started (report-runs.ts)
 *
 * Attributes are ids and outcomes only: never arguments, answers, emails or tokens, the same rule
 * as the audit log. When a request is not sampled, or in the tests, `span` just runs `work`.
 */
import { tracing } from "cloudflare:workers";

type Attributes = Record<string, string | number | boolean | undefined>;

export async function span<T>(name: string, attributes: Attributes, work: (set: (more: Attributes) => void) => Promise<T>): Promise<T> {
  // Not every runtime has tracing (the Vitest pool may not): then there is nothing to record.
  if (!tracing?.enterSpan) return work(() => undefined);
  return tracing.enterSpan(name, async (s) => {
    const set = (more: Attributes) => void (s.isTraced && s.setAttributes(more));
    set(attributes);
    try {
      return await work(set);
    } catch (error) {
      // The error's kind only: its message can quote Postgres or a person's input.
      if (s.isTraced) s.recordException({ name: error instanceof Error ? error.name : "Error" });
      throw error;
    }
  });
}

/** What kind of failure an error is, for logs and spans: its class name, never its message. */
export const errorKind = (error: unknown): string => (error instanceof Error ? error.name || "Error" : typeof error);
