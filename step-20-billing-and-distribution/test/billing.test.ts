import { createMessageBatch, getQueueResult, createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImportMessage } from "../src/imports";
import worker from "../src/index";
import { monthOf, reportCost } from "../src/plans";
import { hmacHex } from "../src/stripe";
import { usageOf } from "../src/usage";
import { userStateOf } from "../src/user-state";
import {
  addMember,
  callTool,
  callToolWithForms,
  confirmationAsked,
  confirmTool,
  connect,
  createUser,
  makeDedicated,
  mcpFetch,
  putOnPlan,
  textOf,
  type McpReply,
  type TestUser,
} from "./helpers";
import { testQueryIn, type TestDb } from "./setup";

// Step 20: plans, usage limits and Stripe. Stripe itself is never called: the FAKE_STRIPE service
// binding (vitest.config.ts) answers the two API calls, and the tests sign webhook events with the
// test webhook secret, exactly as Stripe would.

const structured = (reply: McpReply) => (reply.result?.structuredContent ?? {}) as Record<string, any>; // any: each tool's own shape
const isError = (reply: McpReply) => reply.error !== undefined || reply.result?.isError === true;
const MONTH = monthOf();

type Company = { user: TestUser; token: string; orgId: string; db: TestDb };

/** A new company with its own admin, on `plan`, signed in. */
async function company(name: string, plan: "free" | "team" | "business" = "free", dedicated = false): Promise<Company> {
  const user = await createUser(name);
  if (dedicated) await makeDedicated(user.personalOrgId);
  await putOnPlan(user.personalOrgId, plan);
  const token = await connect(user, user.personalOrgId);
  return { user, token, orgId: user.personalOrgId, db: dedicated ? "enterprise" : "shared" };
}

const planOf = async (c: Company) => String((await testQueryIn(c.db, "SELECT plan_id FROM company_billing WHERE org_id = $1", [c.orgId]))[0]?.plan_id ?? "free");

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

/** A fresh write limit, so tests that call write tools do not trip it. */
const freshWrites = (c: Company) => runInDurableObject(userStateOf({ orgId: c.orgId, userId: c.user.userId }), (_o, state) => state.storage.kv.delete("writes"));

afterEach(() => vi.restoreAllMocks());

describe("the plans", () => {
  it("get_my_plan shows the plan, this month's use and every plan, on its screen, and costs nothing", async () => {
    const c = await company("PlanReader");
    await callTool("list_orders", {}, c.token);
    const reply = await callTool("get_my_plan", {}, c.token);
    expect(isError(reply)).toBe(false);
    const plan = structured(reply);
    expect(plan).toMatchObject({ plan: { id: "free", monthly_calls: 300 }, month: MONTH, used: 1, limit: 300, can_upgrade: true });
    expect(plan.plans.map((p: { id: string }) => p.id)).toEqual(["free", "team", "business"]);
    // get_my_plan itself was not counted.
    expect(await usedOf(c)).toBe(1);
  });

  it("Free does not include reports or bulk imports", async () => {
    const c = await company("FreeReports");
    expect(textOf(await callTool("start_sales_report", { year: 2026 }, c.token))).toContain("not part of the Free plan");
    const csv = "customer,order_date,product,quantity\nKarachi Foods,2026-11-03,Basmati Rice 5kg,1";
    expect(textOf(await callTool("bulk_import_orders", { csv }, c.token))).toContain("not part of the company's current plan");
  });
});

describe("the monthly limit", () => {
  it("at the limit, a tool answers with a clear, recoverable message and an upgrade link to Stripe, and does nothing", async () => {
    const c = await company("AtLimit");
    await setUsed(c, 300);
    const reply = await callTool("list_orders", {}, c.token);
    expect(isError(reply)).toBe(true);
    const text = textOf(reply);
    expect(text).toContain("Monthly limit reached");
    expect(text).toContain("300 of the 300 calls");
    expect(text).toMatch(/https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_/);
    // The link is a Checkout recorded against this company, for the next plan up.
    const sessions = await testQueryIn("shared", "SELECT plan_id FROM checkout_sessions WHERE org_id = $1", [c.orgId]);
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
    const text = textOf(await callTool("list_orders", {}, memberToken));
    expect(text).toContain("Only a company owner or admin can upgrade");
    expect(text).not.toContain("checkout.stripe.com");
  });

  it("20 calls at the same moment cannot pass the limit together", async () => {
    const c = await company("Concurrent");
    await setUsed(c, 290);
    const replies = await Promise.all(Array.from({ length: 20 }, () => callTool("list_orders", { limit: 1 }, c.token)));
    const passed = replies.filter((r) => !isError(r)).length;
    expect(passed).toBe(10);
    expect(replies.filter((r) => textOf(r).includes("Monthly limit reached"))).toHaveLength(10);
    expect(await usedOf(c)).toBe(300);
  });

  it("counts each company on its own (tenant isolation)", async () => {
    const a = await company("UsageA");
    const b = await company("UsageB", "free", true);
    await setUsed(a, 300);
    expect(textOf(await callTool("list_orders", {}, a.token))).toContain("Monthly limit reached");
    expect(isError(await callTool("list_orders", {}, b.token))).toBe(false);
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
    expect(textOf(reply)).toContain("only company admins can use upgrade_plan");
    expect(await testQueryIn("shared", "SELECT 1 FROM checkout_sessions WHERE org_id = $1", [c.orgId])).toHaveLength(0);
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
    const c = await company("Paid", "free", true);
    await setUsed(c, 300);
    const sessionId = await checkoutFor(c);
    expect((await paid(sessionId)).body.outcome).toBe("applied");
    expect(await planOf(c)).toBe("team");
    expect(isError(await callTool("list_orders", {}, c.token))).toBe(false);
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
    const events = await testQueryIn("shared", "SELECT outcome FROM stripe_events WHERE org_id = $1", [c.orgId]);
    expect(events).toHaveLength(1);
  });

  it("an older event that arrives later does not undo a newer one", async () => {
    const c = await company("OutOfOrder");
    const sessionId = await checkoutFor(c);
    const now = Math.floor(Date.now() / 1000);
    await paid(sessionId, {}, { created: now - 600 });
    const sub = `sub_test_${sessionId}`;
    // Newer: upgraded to Business. Older (sent later): still on Team.
    expect((await subscription(sub, "active", "stockroom_business_monthly", { created: now })).body.outcome).toBe("applied");
    expect((await subscription(sub, "active", "stockroom_team_monthly", { created: now - 60 })).body.outcome).toBe("ignored_old");
    expect(await planOf(c)).toBe("business");
  });
});

describe("a cancellation stops queued work at its next run-time check", () => {
  let sent: ImportMessage[] = [];
  beforeEach(() => {
    sent = [];
    vi.spyOn(env.ORDER_IMPORTS, "sendBatch").mockImplementation(async (messages) => {
      for (const message of messages) sent.push(message.body as ImportMessage);
      return undefined as never;
    });
  });

  it("an import queued on Team stops, saving nothing, once the subscription is cancelled", async () => {
    const c = await company("CancelledImport");
    await testQueryIn("shared", "SELECT copy_demo_data($1)", [c.orgId]);
    // Paid for through Stripe, so there is a subscription to cancel.
    const sessionId = await checkoutFor(c);
    await paid(sessionId);
    await freshWrites(c);
    const orders = async () => Number((await testQueryIn("shared", "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [c.orgId]))[0]?.n);
    const before = await orders();
    const reply = await confirmTool("bulk_import_orders", { csv: "customer,order_date,product,quantity\nKarachi Foods,2026-11-03,Basmati Rice 5kg,7" }, c.token);
    expect(isError(reply), textOf(reply)).toBe(false);
    expect(sent).toHaveLength(1);

    // The subscription ends while the rows wait on the queue.
    expect((await sendEvent("customer.subscription.deleted", { id: `sub_test_${sessionId}`, object: "subscription", status: "canceled" })).body.outcome).toBe("applied");
    expect(await planOf(c)).toBe("free");

    const batch = createMessageBatch("learn-mcp-step-20-order-imports", sent.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })));
    await worker.queue(batch, env);
    await getQueueResult(batch, createExecutionContext());
    expect(await orders()).toBe(before);
    const status = structured(await callTool("get_import_status", { import_id: structured(reply).import_id }, c.token));
    expect(status.status).toBe("refused");
    expect(JSON.stringify(status)).toContain("no longer includes bulk imports");
  });
});

describe("a costly action is confirmed first", () => {
  it("a year-long report on Team asks first, saying how much of the limit it uses, and counts only once agreed", async () => {
    const c = await company("CostlyReport", "team");
    await testQueryIn("shared", "SELECT copy_demo_data($1)", [c.orgId]);
    await freshWrites(c);
    const cost = reportCost("2026-01", "2026-12");
    expect(cost).toBe(600);
    const first = await callTool("start_sales_report", { year: 2026 }, c.token);
    expect(confirmationAsked(first)).toBeDefined();
    expect(textOf(first)).toContain("uses 600 of the 5,000 calls in your Team plan this month (12%)");
    expect(await usedOf(c)).toBe(1);
    const done = await confirmTool("start_sales_report", { year: 2026 }, c.token);
    expect(isError(done), textOf(done)).toBe(false);
    // The three tool calls plus the report's 600.
    expect(await usedOf(c)).toBe(1 + 1 + 1 + cost);
  });

  it("an app with forms gets a form-mode confirmation", async () => {
    const c = await company("CostlyForm", "team");
    await freshWrites(c);
    const reply = await callToolWithForms("start_sales_report", { year: 2026 }, c.token);
    expect(reply.result).toMatchObject({ resultType: "input_required" });
    expect(JSON.stringify(reply.result?.inputRequests)).toContain("600 of the 5,000 calls");
  });

  it("a report that would pass the limit is refused before it starts", async () => {
    const c = await company("ReportOverLimit", "team");
    await freshWrites(c);
    await setUsed(c, 4500);
    const reply = await confirmTool("start_sales_report", { year: 2026 }, c.token);
    expect(textOf(reply)).toContain("Monthly limit reached");
    expect(await testQueryIn("shared", "SELECT 1 FROM reports WHERE org_id = $1", [c.orgId])).toHaveLength(0);
  });

  it("a report that does not start (no orders in that year) gives its calls back", async () => {
    const c = await company("EmptyYear", "team");
    await freshWrites(c);
    const reply = await confirmTool("start_sales_report", { year: 2026 }, c.token);
    expect(textOf(reply)).toContain("no orders in 2026");
    expect(await usedOf(c)).toBe(2);
  });
});

describe("the ChatGPT listing setting", () => {
  it("SHOW_UPGRADE_LINKS off keeps the limit but drops plans and links", async () => {
    const c = await company("NoLinks");
    vi.spyOn(env, "SHOW_UPGRADE_LINKS", "get").mockReturnValue("off" as never);
    await setUsed(c, 300);
    const text = textOf(await callTool("list_orders", {}, c.token));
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
