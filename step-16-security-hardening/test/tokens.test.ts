/**
 * Step 16: the checks on every access token. Each token below is signed with the server's OWN key,
 * so only the claim we changed can be the reason it is refused.
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";
import { mcpFetch, newSignedInUser } from "./helpers";

let claims: Record<string, unknown>;
const auth = createAuth({ database: env.DB, secret: env.BETTER_AUTH_SECRET, baseURL: env.BETTER_AUTH_URL });
const sign = async (change: Record<string, unknown>) => (await auth.api.signJWT({ body: { payload: { ...claims, ...change } } })).token;
const status = async (token: string) => (await mcpFetch("tools/list", {}, { token })).status;

beforeAll(async () => {
  const { token } = await newSignedInUser("Tahir");
  claims = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
});

describe("access tokens", () => {
  it("accepts the same claims, signed by our key (so the tests below are fair)", async () => {
    expect(await status(await sign({}))).toBe(200);
  });

  it("refuses a token made for another server (audience)", async () => {
    expect(await status(await sign({ aud: "https://other-server.example.com/mcp" }))).toBe(401);
  });

  it("refuses a token from another issuer", async () => {
    expect(await status(await sign({ iss: "https://evil.example.com/api/auth" }))).toBe(401);
  });

  it("refuses an expired token", async () => {
    const now = Math.floor(Date.now() / 1000);
    expect(await status(await sign({ iat: now - 7200, exp: now - 60 }))).toBe(401);
  });

  it("refuses a token for a company the person is not in (a changed org claim, even well signed)", async () => {
    const response = await mcpFetch("tools/list", {}, { token: await sign({ org_id: "some-other-company" }) });
    expect(response.status).toBe(403);
  });

  it("answers 401 with where to sign in, and never echoes the token", async () => {
    const bad = await sign({ aud: "https://other-server.example.com/mcp" });
    const response = await mcpFetch("tools/list", {}, { token: bad });
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata=");
    expect(await response.text()).not.toContain(bad);
  });
});

describe("request size", () => {
  it("refuses a body over 256 KB before reading it", async () => {
    const response = await mcpFetch("tools/call", { name: "bulk_import_orders", arguments: { csv: "x".repeat(300 * 1024) } });
    expect(response.status).toBe(413);
  });
});
