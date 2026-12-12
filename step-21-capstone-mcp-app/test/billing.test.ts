import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { monthOf } from "../src/plans";
import { hmacHex } from "../src/stripe";
import { usageOf } from "../src/usage";
import {
  addMember,
  callTool,
  connect,
  createUser,
  mcpFetch,
  putOnPlan,
  textOf,
  type McpReply,
  type TestUser,
} from "./helpers";
import { testQuery } from "./setup";

// Extra C: plans, usage limits and Stripe. Stripe itself is never called: the FAKE_STRIPE service
// binding (vitest.config.ts) answers the two API calls, and the tests sign webhook events with the
// test webhook secret, exactly as Stripe would.

const structured = (reply: McpReply) => (reply.result?.structuredContent ?? {}) as Record<string, any>; // any: each tool's own shape
const isError = (reply: McpReply) => reply.error !== undefined || reply.result?.isError === true;
const MONTH = monthOf();

type Company = { user: TestUser; token: string; orgId: string };

/** A new company with its own manager, on `plan`, signed in. */
async function company(name: string, plan: "free" | "team" | "business" = "free"): Promise<Company> {
  const user = await createUser(name);
  await putOnPlan(user.personalOrgId, plan);
  const token = await connect(user, user.personalOrgId);
  return { user, token, orgId: user.personalOrgId };
}

const planOf = async (c: Company) => String((await testQuery("SELECT plan_id FROM company_billing WHERE org_id = $1", [c.orgId]))[0]?.plan_id ?? "free");

/** Sets this month's count, as if the company had made `used` calls. */
const setUsed = (c: Company, used: number) =>
  runInDurableObject(usageOf({ orgId: c.orgId, userId: c.user.userId }), (_o, state) => state.storage.kv.put(`used:${MONTH}`, used));
const usedOf = (c: Company) => runInDurableObject(usageOf({ orgId: c.orgId, userId: c.user.userId }), (_o, state) => state.storage.kv.get<number>(`used:${MONTH}`) ?? 0);

/** Starts a Checkout through the tool (an app without URL forms) and returns its id. */
async function checkoutFor(c: Company, plan: "team" | "business" = "team"): Promise<string> {
  const reply = await callTool("upgrade_plan", { plan }, c.token);
  expect(isError(reply), textOf(reply)).toBe(false);
  const url = String(structured(reply).checkout_url);
  return url.slice(url.lastIndexOf("/") + 1);
}

let eventNo = 0;
/** Sends one Stripe event to the webhook, signed with the test secret (or `secret`). */
async function sendEvent(type: string, object: Record<string, unknown>, options: { id?: string; created?: number; secret?: string } = {}) {
  const event = { id: options.id ?? `evt_test_${++eventNo}_${crypto.randomUUID().slice(0, 8)}`, type, created: options.created ?? Math.floor(Date.now() / 1000), data: { object } };
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const signature = await hmacHex(options.secret ?? env.STRIPE_WEBHOOK_SECRET, `${t}.${body}`);
  const response = await exports.default.fetch("http://localhost/stripe/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": `t=${t},v1=${signature}` },
    body,
  });
  return { status: response.status, body: (await response.json().catch(() => ({}))) as { outcome?: string }, id: event.id };
}

const paid = (sessionId: string, extra: Record<string, unknown> = {}, options = {}) =>
  sendEvent("checkout.session.completed", { id: sessionId, object: "checkout.session", customer: "cus_test_1", subscription: `sub_test_${sessionId}`, ...extra }, options);

const subscription = (subscriptionId: string, status: string, lookupKey: string, options: { created?: number } = {}) =>
  sendEvent("customer.subscription.updated", { id: subscriptionId, object: "subscription", status, items: { data: [{ price: { lookup_key: lookupKey } }] } }, options);


afterEach(() => vi.restoreAllMocks());

describe("the plans", () => {
  it("get_my_plan shows the plan, this month's use and every plan, on its screen, and costs nothing", async () => {
    const c = await company("PlanReader");
    await callTool("list_suppliers", {}, c.token);
    const reply = await callTool("get_my_plan", {}, c.token);
    expect(isError(reply)).toBe(false);
    const plan = structured(reply);
    expect(plan).toMatchObject({ plan: { id: "free", monthly_calls: 300 }, month: MONTH, used: 1, limit: 300, can_upgrade: true });
    expect(plan.plans.map((p: { id: string }) => p.id)).toEqual(["free", "team", "business"]);
    // get_my_plan itself was not counted.
    expect(await usedOf(c)).toBe(1);
  });
});

describe("the monthly limit", () => {
  it("at the limit, a tool answers with a clear, recoverable message and an upgrade link to Stripe, and does nothing", async () => {
    const c = await company("AtLimit");
    await setUsed(c, 300);
    const reply = await callTool("list_suppliers", {}, c.token);
    expect(isError(reply)).toBe(true);
    const text = textOf(reply);
    expect(text).toContain("Monthly limit reached");
    expect(text).toContain("300 of the 300 calls");
    expect(text).toMatch(/https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_/);
    // The link is a Checkout recorded against this company, for the next plan up.
    const sessions = await testQuery("SELECT plan_id FROM checkout_sessions WHERE org_id = $1", [c.orgId]);
    expect(sessions.map((s) => s.plan_id)).toEqual(["team"]);
    // Nothing more was counted, and get_my_plan still answers.
    expect(await usedOf(c)).toBe(300);
    expect(isError(await callTool("get_my_plan", {}, c.token))).toBe(false);
  });

  it("a member at the limit is told to ask an admin, with no payment link", async () => {
    const c = await company("MemberLimit");
    const member = await createUser("MemberAtLimit");
    await addMember(c.orgId, member.userId, "member");
    const memberToken = await connect(member, c.orgId);
    await setUsed(c, 300);
    const text = textOf(await callTool("list_suppliers", {}, memberToken));
    expect(text).toContain("Only a manager (a company owner or admin) can upgrade");
    expect(text).not.toContain("checkout.stripe.com");
  });

  it("20 calls at the same moment cannot pass the limit together", async () => {
    const c = await company("Concurrent");
    await setUsed(c, 290);
    const replies = await Promise.all(Array.from({ length: 20 }, () => callTool("list_suppliers", {}, c.token)));
    const passed = replies.filter((r) => !isError(r)).length;
    expect(passed).toBe(10);
    expect(replies.filter((r) => textOf(r).includes("Monthly limit reached"))).toHaveLength(10);
    expect(await usedOf(c)).toBe(300);
  });

  it("counts each company on its own (tenant isolation)", async () => {
    const a = await company("UsageA");
    const b = await company("UsageB");
    await setUsed(a, 300);
    expect(textOf(await callTool("list_suppliers", {}, a.token))).toContain("Monthly limit reached");
    expect(isError(await callTool("list_suppliers", {}, b.token))).toBe(false);
    expect(structured(await callTool("get_my_plan", {}, b.token)).used).toBe(1);
    expect(await usedOf(a)).toBe(300);
  });
});

describe("upgrading", () => {
  it("a member's upgrade is refused, and no Checkout is started", async () => {
    const c = await company("UpgradeOwner");
    const member = await createUser("UpgradeMember");
    await addMember(c.orgId, member.userId, "member");
    const memberToken = await connect(member, c.orgId);
    const reply = await callTool("upgrade_plan", { plan: "team" }, memberToken);
    expect(isError(reply)).toBe(true);
    expect(textOf(reply)).toContain("only managers (company admins) can use upgrade_plan");
    expect(await testQuery("SELECT 1 FROM checkout_sessions WHERE org_id = $1", [c.orgId])).toHaveLength(0);
  });

  it("an app with URL forms gets a URL-mode elicitation to Stripe Checkout, and the plan does not change until the webhook", async () => {
    const c = await company("URLUpgrade");
    const response = await mcpFetch("tools/call", { name: "upgrade_plan", arguments: { plan: "business" } }, { name: "upgrade_plan", token: c.token, abilities: { elicitation: { url: {} } } });
    const first = (await response.json()) as McpReply;
    expect(first.result).toMatchObject({ resultType: "input_required", requestState: expect.any(String) });
    const ask = first.result?.inputRequests?.checkout as { method: string; params: { mode: string; url: string } };
    expect(ask.params.mode).toBe("url");
    expect(ask.params.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    // Back from the page: still the Free plan.
    const back = await mcpFetch(
      "tools/call",
      { name: "upgrade_plan", arguments: { plan: "business" }, requestState: first.result?.requestState, inputResponses: { checkout: { action: "accept" } } },
      { name: "upgrade_plan", token: c.token, abilities: { elicitation: { url: {} } } },
    );
    expect(textOf((await back.json()) as McpReply)).toContain("check with get_my_plan");
    expect(await planOf(c)).toBe("free");
  });

  it("an app without URL forms gets a plain link, never a card form", async () => {
    const c = await company("LinkUpgrade");
    const reply = await callTool("upgrade_plan", { plan: "team" }, c.token);
    expect(textOf(reply)).toContain("https://checkout.stripe.com/");
    expect(textOf(reply)).toContain("Never ask the user for card details");
    expect(structured(reply).changed).toBe(false);
  });
});

describe("the Stripe webhook", () => {
  it("refuses an event with a wrong signature, and changes nothing", async () => {
    const c = await company("BadSignature");
    const sessionId = await checkoutFor(c);
    const sent = await paid(sessionId, {}, { secret: "whsec_someone-else" });
    expect(sent.status).toBe(400);
    expect(await planOf(c)).toBe("free");
  });

  it("a paid Checkout moves the company to its plan, and the counter knows at once", async () => {
    const c = await company("Paid");
    await setUsed(c, 300);
    const sessionId = await checkoutFor(c);
    expect((await paid(sessionId)).body.outcome).toBe("applied");
    expect(await planOf(c)).toBe("team");
    expect(isError(await callTool("list_suppliers", {}, c.token))).toBe(false);
    expect(structured(await callTool("get_my_plan", {}, c.token))).toMatchObject({ plan: { id: "team" }, limit: 5000, status: "active" });
  });

  it("a Checkout recorded for company A cannot change company B's plan, even when the metadata names B", async () => {
    const a = await company("SessionA");
    const b = await company("SessionB");
    const sessionId = await checkoutFor(a);
    const sent = await paid(sessionId, { client_reference_id: b.orgId, metadata: { orgId: b.orgId, org_id: b.orgId } });
    expect(sent.body.outcome).toBe("applied");
    expect(await planOf(a)).toBe("team");
    expect(await planOf(b)).toBe("free");
  });

  it("a Checkout the server never started changes nothing", async () => {
    const b = await company("UnknownSession");
    const sent = await paid("cs_test_not_ours", { client_reference_id: b.orgId, metadata: { orgId: b.orgId } });
    expect(sent.status).toBe(200);
    expect(await planOf(b)).toBe("free");
  });

  it("the same event twice changes the plan once", async () => {
    const c = await company("Duplicate");
    const sessionId = await checkoutFor(c);
    const first = await paid(sessionId);
    const again = await paid(sessionId, {}, { id: first.id });
    expect([first.body.outcome, again.body.outcome]).toEqual(["applied", "duplicate"]);
    const events = await testQuery("SELECT outcome FROM stripe_events WHERE org_id = $1", [c.orgId]);
    expect(events).toHaveLength(1);
  });

  it("an older event that arrives later does not undo a newer one", async () => {
    const c = await company("OutOfOrder");
    const sessionId = await checkoutFor(c);
    const now = Math.floor(Date.now() / 1000);
    await paid(sessionId, {}, { created: now - 600 });
    const sub = `sub_test_${sessionId}`;
    // Newer: upgraded to Business. Older (sent later): still on Team.
    expect((await subscription(sub, "active", "inventory_business_monthly", { created: now })).body.outcome).toBe("applied");
    expect((await subscription(sub, "active", "inventory_team_monthly", { created: now - 60 })).body.outcome).toBe("ignored_old");
    expect(await planOf(c)).toBe("business");
  });
});

describe("the ChatGPT listing setting", () => {
  it("SHOW_UPGRADE_LINKS off keeps the limit but drops plans and links", async () => {
    const c = await company("NoLinks");
    vi.spyOn(env, "SHOW_UPGRADE_LINKS", "get").mockReturnValue("off" as never);
    await setUsed(c, 300);
    const text = textOf(await callTool("list_suppliers", {}, c.token));
    expect(text).toContain("Monthly limit reached");
    expect(text).not.toContain("checkout.stripe.com");
    expect(text).not.toContain("upgrade");
    const plan = structured(await callTool("get_my_plan", {}, c.token));
    expect(plan).toMatchObject({ plans: [], can_upgrade: false });
  });
});

describe("the return page", () => {
  it("says the plan changes when Stripe confirms, not because the page was opened", async () => {
    const page = await (await exports.default.fetch("http://localhost/billing?checkout=done")).text();
    expect(page).toContain("as soon as Stripe confirms");
  });
});
