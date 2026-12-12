import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { callTool, mcpFetch, newSignedInUser, textOf, type McpReply, type TestUser } from "./helpers";

let user: TestUser;
let token: string;
beforeAll(async () => ({ user, token } = await newSignedInUser("Rizwan")));
afterEach(() => vi.restoreAllMocks());

describe("the call limit", () => {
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
});
