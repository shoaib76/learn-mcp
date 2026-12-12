/**
 * Step 17: every tool call leaves one structured log line that says enough to debug it, and
 * nothing it must not say. The spans (src/telemetry.ts) never change what a call returns.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { errorKind, span } from "../src/telemetry";
import { callTool, mcpFetch, newSignedInUser, type McpReply, type TestUser } from "./helpers";

let user: TestUser;
let token: string;
beforeAll(async () => ({ user, token } = await newSignedInUser("Hina")));
afterEach(() => vi.restoreAllMocks());

/** Runs `work` and returns the audit lines it logged. */
async function auditLines(work: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
  await work();
  return lines.filter((l) => l.includes('"event":"audit"')).map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("the structured log of each call", () => {
  it("has the tool, the company, the user, the time and the outcome of a call that worked", async () => {
    const [line] = await auditLines(() => callTool("list_orders", { limit: 2 }, token));
    expect(line).toMatchObject({ event: "audit", tool: "list_orders", outcome: "ok", orgId: user.personalOrgId, userId: user.userId, requestId: expect.any(String), ms: expect.any(Number) });
    expect(line).not.toHaveProperty("errorType");
  });

  it("names the kind of error when a tool returns one, but never the arguments or the message", async () => {
    const [line] = await auditLines(() => callTool("get_order", { order_no: "SO-99999" }, token));
    expect(line).toMatchObject({ tool: "get_order", outcome: "error", errorType: "tool_error" });
    expect(JSON.stringify(line)).not.toContain("SO-99999");
  });

  it("logs the events/... and tasks/... requests too, with the method as the tool", async () => {
    const lines = await auditLines(async () => (await mcpFetch("events/poll", { name: "order.created", cursor: null }, { token })).json() as Promise<McpReply>);
    expect(lines.map((l) => [l.tool, l.outcome])).toEqual([["events/poll", "ok"]]);
  });

  it("never logs the bearer token", async () => {
    const lines = await auditLines(() => callTool("get_company_settings", {}, token));
    expect(JSON.stringify(lines)).not.toContain(token);
  });
});

describe("spans", () => {
  it("return what the work returns, and pass its error on unchanged", async () => {
    await expect(span("test.ok", { a: 1 }, async () => 42)).resolves.toBe(42);
    const boom = new TypeError("the private message");
    await expect(span("test.fail", {}, async () => Promise.reject(boom))).rejects.toBe(boom);
  });

  it("record the kind of an error, never its message", () => {
    expect(errorKind(new TypeError("Postgres said: secret detail"))).toBe("TypeError");
    expect(errorKind("text")).toBe("string");
  });
});
