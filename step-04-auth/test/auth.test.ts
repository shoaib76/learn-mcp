import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

import {
  addMember,
  authPost,
  callTool,
  connect,
  createUser,
  lastStops,
  mcpFetch,
  newSignedInUser,
  removeMember,
  setRole,
  textOf,
  type TestUser,
} from "./helpers";

// The tests for what step 4 adds: sign-in, discovery, per-user notes,
// companies, roles, and the admin-only tool.

const get = (path: string) => exports.default.fetch(`http://localhost${path}`);

describe("without a valid token", () => {
  it("answers 401 and says where to find the sign-in details", async () => {
    const response = await mcpFetch("tools/list", {}, { token: "" });
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain('resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"');
  });

  it("refuses a made-up token", async () => {
    const response = await mcpFetch("tools/list", {}, { token: "not.a.real-token" });
    expect(response.status).toBe(401);
  });

  it("refuses a token with a forged signature", async () => {
    const { token } = await newSignedInUser("Forger");
    const [header, payload] = token.split(".");
    const response = await mcpFetch("tools/list", {}, { token: `${header}.${payload}.AAAAforgedsignatureAAAA` });
    expect(response.status).toBe(401);
  });
});

describe("discovery documents", () => {
  it("publishes protected-resource metadata that points to our auth server", async () => {
    const response = await get("/.well-known/oauth-protected-resource/mcp");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as { resource: string; authorization_servers: string[] };
    expect(metadata.resource).toBe("http://localhost/mcp");
    expect(metadata.authorization_servers).toEqual(["http://localhost/api/auth"]);
  });

  it("publishes authorization-server metadata with CIMD preferred and DCR as fallback", async () => {
    const response = await get("/.well-known/oauth-authorization-server/api/auth");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.issuer).toBe("http://localhost/api/auth");
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.registration_endpoint).toBe("http://localhost/api/auth/oauth2/register");
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("serves the sign-in and consent pages with strict security headers", async () => {
    for (const path of ["/sign-in", "/sign-up", "/consent", "/select-company"]) {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    }
  });
});

describe("creating an account while connecting", () => {
  it("makes a personal company and goes straight to consent, with no company to choose", async () => {
    const newcomer: TestUser = { name: "Newcomer", email: `newcomer-${crypto.randomUUID().slice(0, 8)}@example.com`, password: "a-long-new-password", userId: "", personalOrgId: "" };
    const token = await connect(newcomer, undefined, { signUp: true });
    expect(lastStops.at(-1)).toBe("/consent");
    const reply = await callTool("list_company_members", {}, token);
    expect(reply.result?.structuredContent?.members).toEqual([expect.objectContaining({ email: newcomer.email, role: "admin" })]);
  });
});

describe("sign-in mistakes", () => {
  it("refuses a wrong password with a clear message", async () => {
    const user = await createUser("Wrong");
    await expect(connect({ ...user, password: "not-the-password" })).rejects.toThrow(/Invalid email or password/);
  });

  it("refuses a password shorter than 10 characters", async () => {
    const response = await authPost("/api/auth/sign-up/email", { name: "Tiny", email: "tiny@example.com", password: "short" });
    expect(response.status).toBe(400);
  });

  it("slows down someone guessing passwords: too many tries from one IP get 429", async () => {
    const user = await createUser("Target");
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const response = await authPost("/api/auth/sign-in/email", { email: user.email, password: `guess-number-${i}` }, undefined, "10.99.99.99");
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 3)).toEqual([401, 401, 401]);
    expect(statuses).toContain(429);
  });

  it("gives no code, only access_denied, when the user clicks Deny", async () => {
    const user = await createUser("Denier");
    const url = await connect(user, undefined, { deny: true });
    expect(url).toContain("error=access_denied");
    expect(url).not.toContain("code=");
  });
});

describe("each user sees only their own notes", () => {
  let aliToken: string;
  let saraToken: string;
  let aliNoteId: string;

  beforeAll(async () => {
    aliToken = (await newSignedInUser("Ali")).token;
    saraToken = (await newSignedInUser("Sara")).token;
    const created = await callTool("create_note", { title: "Ali's secret deal", body: "20% discount for Karachi Foods." }, aliToken);
    aliNoteId = created.result?.structuredContent?.id as string;
  });

  it("lets Ali read his own note", async () => {
    const reply = await callTool("get_note", { id: aliNoteId }, aliToken);
    expect(reply.result?.structuredContent?.title).toBe("Ali's secret deal");
  });

  it("does not show Ali's note in Sara's list", async () => {
    const reply = await callTool("list_notes", { limit: 50 }, saraToken);
    const ids = (reply.result?.structuredContent?.notes as { id: string }[]).map((n) => n.id);
    expect(ids).not.toContain(aliNoteId);
  });

  it("says 'not found' when Sara asks for Ali's note by its id", async () => {
    const reply = await callTool("get_note", { id: aliNoteId }, saraToken);
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).not.toContain("20% discount");
  });

  it("does not let Sara delete Ali's note", async () => {
    const reply = await callTool("delete_note", { id: aliNoteId }, saraToken);
    expect(reply.result?.isError).toBe(true);
    const still = await callTool("get_note", { id: aliNoteId }, aliToken);
    expect(still.result?.structuredContent?.id).toBe(aliNoteId);
  });

  it("does not let Sara read Ali's note as a note:// resource", async () => {
    const response = await mcpFetch("resources/read", { uri: `note://${aliNoteId}` }, { token: saraToken });
    const reply = (await response.json()) as { error?: unknown; result?: unknown };
    expect(reply.error).toBeDefined();
    expect(JSON.stringify(reply)).not.toContain("20% discount");
  });

  it("ignores a company or user id slipped into the arguments", async () => {
    // The schemas have no such fields, so the extra ones are dropped or refused, never used.
    const reply = await callTool("list_notes", { limit: 50, userId: "someone-else", orgId: "another-company" }, saraToken);
    const ids = ((reply.result?.structuredContent?.notes ?? []) as { id: string }[]).map((n) => n.id);
    expect(ids).not.toContain(aliNoteId);
  });
});

describe("companies and roles", () => {
  let admin: TestUser;
  let adminToken: string;
  let worker: TestUser;

  beforeAll(async () => {
    ({ user: admin, token: adminToken } = await newSignedInUser("Hina"));
    // Hina's company takes on a second person, Omar, as a plain member.
    worker = await createUser("Omar");
    await addMember(admin.personalOrgId, worker.userId, "member");
  });

  it("gives every new user a personal company where they are the admin", async () => {
    const reply = await callTool("list_company_members", {}, adminToken);
    expect(reply.result?.isError).toBeUndefined();
    const members = reply.result?.structuredContent?.members as { email: string; role: string }[];
    expect(members.find((m) => m.email === admin.email)?.role).toBe("admin");
  });

  it("lets the admin see every member of the company", async () => {
    const reply = await callTool("list_company_members", {}, adminToken);
    const emails = (reply.result?.structuredContent?.members as { email: string }[]).map((m) => m.email);
    expect(emails.sort()).toEqual([admin.email, worker.email].sort());
  });

  it("refuses the admin tool to a member with a clear 403-style error", async () => {
    const token = await connect(worker, admin.personalOrgId);
    const reply = await callTool("list_company_members", {}, token);
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("403");
    expect(textOf(reply)).toContain("only company admins");
  });

  it("checks the role on every call: a promotion and a demotion count at once", async () => {
    const token = await connect(worker, admin.personalOrgId);
    await setRole(admin.personalOrgId, worker.userId, "admin");
    expect((await callTool("list_company_members", {}, token)).result?.isError).toBeUndefined();
    await setRole(admin.personalOrgId, worker.userId, "member");
    expect((await callTool("list_company_members", {}, token)).result?.isError).toBe(true);
  });

  it("keeps a member's notes apart in each company they belong to", async () => {
    const inHinasCompany = await connect(worker, admin.personalOrgId);
    const inOwnCompany = await connect(worker, worker.personalOrgId);
    const created = await callTool("create_note", { title: "Work note", body: "For Hina's company only." }, inHinasCompany);
    const id = created.result?.structuredContent?.id as string;
    expect((await callTool("get_note", { id }, inOwnCompany)).result?.isError).toBe(true);
    // And the admin of the company still cannot read a member's note: notes are per user.
    expect((await callTool("get_note", { id }, adminToken)).result?.isError).toBe(true);
  });

  it("shuts a removed member out on their next call, even with an unexpired token", async () => {
    const leaver = await createUser("Zara");
    await addMember(admin.personalOrgId, leaver.userId, "member");
    const token = await connect(leaver, admin.personalOrgId);
    expect((await mcpFetch("tools/list", {}, { token })).status).toBe(200);

    await removeMember(admin.personalOrgId, leaver.userId);
    const response = await mcpFetch("tools/list", {}, { token });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no longer a member");
  });
});
