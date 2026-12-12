import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { callTool, mcpFetch, newSignedInUser, textOf, type McpReply, type TestUser } from "./helpers";

let user: TestUser;
let token: string;
beforeAll(async () => ({ user, token } = await newSignedInUser("Rizwan")));
afterEach(() => vi.restoreAllMocks());

describe("the call limit (step 16)", () => {
  it("is counted per person, from the token, and refuses once it is used up", async () => {
    const keys: string[] = [];
    vi.spyOn(env.CALL_LIMIT, "limit").mockImplementation(async ({ key }) => {
      keys.push(key);
      return { success: keys.length <= 1 };
    });
    expect(textOf(await callTool("get_company_settings", {}, token))).not.toContain("Rate limit");
    const second = await callTool("get_company_settings", {}, token);
    expect(second.result?.isError).toBe(true);
    expect(textOf(second)).toContain("Rate limit reached");
    expect(keys).toEqual([`org:${user.personalOrgId}:user:${user.userId}`, `org:${user.personalOrgId}:user:${user.userId}`]);
  });

  it("also counts events/... and tasks/... requests, which are not tools, and audits them", async () => {
    const keys: string[] = [];
    vi.spyOn(env.CALL_LIMIT, "limit").mockImplementation(async ({ key }) => {
      keys.push(key);
      return { success: keys.length <= 1 };
    });
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    const poll = async () => (await (await mcpFetch("events/poll", { name: "order.created", cursor: null }, { token })).json()) as McpReply;
    expect((await poll()).error).toBeUndefined();
    const second = await poll();
    expect(second.error?.code).toBe(-32025);
    expect(second.error?.message).toContain("Rate limit reached");
    expect(keys).toEqual([`org:${user.personalOrgId}:user:${user.userId}`, `org:${user.personalOrgId}:user:${user.userId}`]);
    const audits = lines.filter((l) => l.includes('"event":"audit"')).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(audits.map((a) => [a.tool, a.outcome])).toEqual([
      ["events/poll", "ok"],
      ["events/poll", "rate_limited"],
    ]);
  });
});
