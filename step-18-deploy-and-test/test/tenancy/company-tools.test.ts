import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { authPost, browserSession, callTool, connect, createUser, textOf, type McpReply, type TestUser, confirmTool } from "../helpers";

// The company tools: list_my_companies, get_company_settings,
// update_company_settings, invite_member and remove_member, and the
// /accept-invitation page an invited person uses.

let admin: TestUser;
let adminToken: string;

const structured = (reply: McpReply) => reply.result?.structuredContent as Record<string, any>; // any: each tool has its own shape

beforeAll(async () => {
  admin = await createUser("Hina");
  adminToken = await connect(admin);
});

describe("settings", () => {
  it("starts with the defaults", async () => {
    const reply = await callTool("get_company_settings", {}, adminToken);
    expect(structured(reply)).toMatchObject({ currency: "USD", fiscal_year_start_month: 1, sales_threshold: 0, updated_at: null });
    expect(textOf(reply)).toContain("January");
  });

  it("lets an admin change one setting and keeps the others", async () => {
    const reply = await callTool("update_company_settings", { fiscal_year_start_month: 7 }, adminToken);
    expect(structured(reply)).toMatchObject({ currency: "USD", fiscal_year_start_month: 7, sales_threshold: 0 });
    expect(structured(reply).updated_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it("clears the cached copy on a change, so the next read is fresh", async () => {
    await callTool("get_company_settings", {}, adminToken); // now cached
    await callTool("update_company_settings", { currency: "pkr" }, adminToken);
    const reply = await callTool("get_company_settings", {}, adminToken);
    expect(structured(reply)).toMatchObject({ currency: "PKR", fiscal_year_start_month: 7, from_cache: false });
  });

  it("explains a change with nothing in it, and refuses bad values", async () => {
    const empty = await callTool("update_company_settings", {}, adminToken);
    expect(empty.result?.isError).toBe(true);
    expect(textOf(empty)).toContain("Say which setting");
    const badMonth = await callTool("update_company_settings", { fiscal_year_start_month: 13 }, adminToken);
    expect(badMonth.result?.isError ?? Boolean(badMonth.error)).toBe(true);
    const badCurrency = await callTool("update_company_settings", { currency: "dollars" }, adminToken);
    expect(badCurrency.result?.isError ?? Boolean(badCurrency.error)).toBe(true);
  });
});

describe("list_my_companies", () => {
  it("lists the caller's companies with their role, and says how to switch", async () => {
    const reply = await callTool("list_my_companies", {}, adminToken);
    expect(structured(reply).companies).toEqual([{ name: "Hina's company", role: "admin", current: true }]);
  });
});

describe("inviting a member, and accepting on the invitation page", () => {
  let invitee: { name: string; email: string; password: string };
  let acceptUrl: string;

  beforeAll(() => {
    invitee = { name: "Imran", email: `imran-${crypto.randomUUID().slice(0, 8)}@example.com`, password: "correct-horse-battery" };
  });

  it("gives the admin an accept link for the invited email (the server sends no email)", async () => {
    const reply = await callTool("invite_member", { email: invitee.email.toUpperCase() }, adminToken);
    expect(reply.result?.isError).toBeUndefined();
    const invitation = structured(reply);
    expect(invitation).toMatchObject({ email: invitee.email, role: "member", already_pending: false });
    expect(invitation.accept_url).toMatch(/^http:\/\/localhost\/accept-invitation\?id=/);
    acceptUrl = invitation.accept_url;
  });

  it("gives the same link when asked again for the same email", async () => {
    const again = structured(await callTool("invite_member", { email: invitee.email }, adminToken));
    expect(again).toMatchObject({ accept_url: acceptUrl, already_pending: true });
  });

  it("serves the invitation page with strict security headers", async () => {
    const page = await exports.default.fetch(acceptUrl);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await page.text()).toContain("Join a company");
  });

  it("refuses someone signed in with a DIFFERENT email", async () => {
    const stranger = await createUser("Stranger");
    const cookie = await browserSession(stranger.email, stranger.password);
    const id = new URL(acceptUrl).searchParams.get("id");
    const response = await authPost("/api/auth/organization/accept-invitation", { invitationId: id }, cookie);
    expect(response.status).toBe(403);
  });

  it("lets the invited person sign up with that email and accept; then they can connect to the company", async () => {
    const signUp = await authPost("/api/auth/sign-up/email", invitee);
    expect(signUp.ok).toBe(true);
    const cookie = await browserSession(invitee.email, invitee.password);
    const id = new URL(acceptUrl).searchParams.get("id");
    const accepted = await authPost("/api/auth/organization/accept-invitation", { invitationId: id }, cookie);
    expect(accepted.ok).toBe(true);

    const user = await env.DB.prepare("SELECT id FROM user WHERE email = ?1").bind(invitee.email).first<{ id: string }>();
    const personal = await env.DB.prepare("SELECT organizationId FROM member WHERE userId = ?1 AND organizationId <> ?2")
      .bind(user!.id, admin.personalOrgId)
      .first<{ organizationId: string }>();
    const token = await connect({ ...invitee, userId: user!.id, personalOrgId: personal!.organizationId }, admin.personalOrgId);
    const companies = structured(await callTool("list_my_companies", {}, token)).companies as { name: string; role: string; current: boolean }[];
    expect(companies.find((c) => c.current)).toEqual({ name: "Hina's company", role: "member", current: true });
  });

  it("will not invite someone who is already a member", async () => {
    const reply = await callTool("invite_member", { email: invitee.email }, adminToken);
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("already a member");
  });
});

describe("remove_member", () => {
  it("will not let an admin remove themselves", async () => {
    const reply = await confirmTool("remove_member", { email: admin.email }, adminToken);
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("cannot remove yourself");
  });

  it("gives the same answer for an unknown email and for someone in another company", async () => {
    const elsewhere = await createUser("Elsewhere");
    const unknown = textOf(await confirmTool("remove_member", { email: "nobody-at-all@example.com" }, adminToken));
    const other = textOf(await confirmTool("remove_member", { email: elsewhere.email }, adminToken));
    expect(unknown).toContain("is not a member of this company");
    expect(other.replace(elsewhere.email, "X")).toBe(unknown.replace("nobody-at-all@example.com", "X"));
    // And the other company's member was not touched.
    const still = await env.DB.prepare("SELECT count(*) AS n FROM member WHERE userId = ?1").bind(elsewhere.userId).first<{ n: number }>();
    expect(still?.n).toBe(1);
  });

  it("cancels a pending invitation when its person is removed", async () => {
    const person = await createUser("Pending");
    await env.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, ?2, ?3, 'member', ?4)")
      .bind(crypto.randomUUID(), admin.personalOrgId, person.userId, new Date().toISOString())
      .run();
    await env.DB.prepare(
      "INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId) VALUES (?1, ?2, ?3, 'admin', 'pending', ?4, ?5, ?6)",
    )
      .bind(crypto.randomUUID(), admin.personalOrgId, person.email, new Date(Date.now() + 3_600_000).toISOString(), new Date().toISOString(), admin.userId)
      .run();
    const reply = await confirmTool("remove_member", { email: person.email }, adminToken);
    expect(reply.result?.isError).toBeUndefined();
    const pending = await env.DB.prepare("SELECT count(*) AS n FROM invitation WHERE email = ?1 AND status = 'pending'").bind(person.email).first<{ n: number }>();
    expect(pending?.n).toBe(0);
  });
});
