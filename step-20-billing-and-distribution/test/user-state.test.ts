import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DRAFT_LIFE_MS, userStateOf, WINDOW_MS, WRITE_LIMIT, type Draft } from "../src/user-state";
import { addMember, callTool, connect, createUser, makeDedicated, mcpFetch, mcpRequest, newSignedInUser, removeMember, textOf, type McpReply, type TestUser, confirmTool, confirmationAsked } from "./helpers";
import { testQuery, testQueryIn } from "./setup";

// Step 11: the draft order and the rate limit, which live in a Durable Object.

const structured = (reply: McpReply) => (reply.result?.structuredContent ?? {}) as Record<string, any>; // any: each tool's own shape
const isError = (reply: McpReply) => reply.error !== undefined || reply.result?.isError === true;

const RICE = "Basmati Rice 5kg"; // $13.75
const TEA = "Black Tea 950g"; // $7.60

let user: TestUser;
let token: string;

const me = () => userStateOf({ orgId: user.personalOrgId, userId: user.userId });
const add = (args: Record<string, unknown>, t = token) => callTool("add_to_draft", args, t);
const view = async (t = token) => structured(await callTool("view_draft", {}, t));
const orderCount = async () => Number((await testQuery("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [user.personalOrgId]))[0]?.n);

/** Looks at, or changes, what the object has stored. */
const stored = <T>(work: (kv: DurableObjectState["storage"]["kv"]) => T) => runInDurableObject(me(), (_object, state) => work(state.storage.kv));
const alarmOf = () => runInDurableObject(me(), (_object, state) => state.storage.getAlarm());
const fillLimit = () => stored((kv) => kv.put("writes", Array(WRITE_LIMIT).fill(Date.now())));

beforeAll(async () => {
  ({ user, token } = await newSignedInUser("Dina"));
  await testQuery("SELECT copy_demo_data($1)", [user.personalOrgId]);
});

// Each test starts with no draft and no counted writes.
beforeEach(() => runInDurableObject(me(), (_object, state) => state.storage.deleteAll()));
// This file makes well over 100 calls in 10 seconds as one person, so the step 16 call limit is
// switched off here. It has its own tests in test/rate-limit.test.ts.
beforeEach(() => void vi.spyOn(env.CALL_LIMIT, "limit").mockResolvedValue({ success: true }));
afterEach(() => vi.restoreAllMocks());

describe("confirming clear_draft (step 16)", () => {
  it("a confirmation stops working when items are added after the person saw the draft", async () => {
    await add({ customer: "Karachi Foods", items: [{ product: RICE, quantity: 1 }] });
    const asked = confirmationAsked(await callTool("clear_draft", {}, token))!;
    expect(asked.word).toBe("clear");
    await add({ items: [{ product: RICE, quantity: 8 }] });
    const reply = await callTool("clear_draft", { confirmation: { token: asked.token, typed: "clear" } }, token);
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("made for another action");
    expect((await view()).items).toMatchObject([{ quantity: 9 }]);
  });
});

describe("building a draft over several calls", () => {
  it("remembers the customer and products, adds quantities up, and records no sale", async () => {
    const before = await orderCount();
    expect(structured(await add({ customer: "karachi foods" }))).toMatchObject({ customer: "Karachi Foods", items: [], total: 0 });
    await add({ items: [{ product: RICE, quantity: 2 }] });
    const reply = await add({ items: [{ product: "basmati rice 5kg", quantity: 3 }, { product: TEA, quantity: 1 }] });
    expect(structured(reply)).toMatchObject({
      customer: "Karachi Foods",
      items: [{ product: RICE, quantity: 5, unit_price: 13.75, line_total: 68.75 }, { product: TEA, quantity: 1 }],
    });
    expect(await view()).toEqual(structured(reply));
    expect(textOf(reply)).toContain("Not recorded as a sale yet");
    expect(await orderCount()).toBe(before);
  });

  it("another customer replaces the first one, and the products stay", async () => {
    await add({ customer: "Karachi Foods", items: [{ product: RICE, quantity: 1 }] });
    expect(structured(await add({ customer: "Lahore Mart" }))).toMatchObject({ customer: "Lahore Mart", items: [{ product: RICE, quantity: 1 }] });
  });

  it("refuses wrong names at once, and leaves the draft as it was", async () => {
    await add({ items: [{ product: RICE, quantity: 1 }] });
    const product = await add({ items: [{ product: TEA, quantity: 1 }, { product: "Gold Bars", quantity: 1 }] });
    const customer = await add({ customer: "Nobody Ltd" });
    const nothing = await add({});
    for (const reply of [product, customer, nothing]) {
      expect(isError(reply)).toBe(true);
      expect(textOf(reply)).toContain("The draft was not changed.");
    }
    expect((await view()).items).toHaveLength(1);
  });

  it("refuses too many units, and too many products", async () => {
    await add({ items: [{ product: RICE, quantity: 9_999 }] });
    expect(textOf(await add({ items: [{ product: RICE, quantity: 2 }] }))).toContain("over 10000 units");
    const many = Array.from({ length: 21 }, (_, i) => ({ product: `Product ${i}`, quantity: 1 }));
    expect(await me().addToDraft({ items: many })).toMatchObject({ ok: false });
    expect((await view()).items).toMatchObject([{ product: RICE, quantity: 9_999 }]);
  });

  it("keeps every product when calls arrive at the same moment", async () => {
    await Promise.all(Array.from({ length: 10 }, () => add({ items: [{ product: RICE, quantity: 1 }] })));
    expect((await view()).items).toMatchObject([{ product: RICE, quantity: 10 }]);
  });

  it("clear_draft empties it, and view_draft says so", async () => {
    await add({ items: [{ product: RICE, quantity: 1 }] });
    expect(structured(await confirmTool("clear_draft", {}, token))).toEqual({ cleared: true });
    expect(await view()).toEqual({ empty: true, items: [], total: 0, submit_unfinished: false });
    expect(structured(await confirmTool("clear_draft", {}, token))).toEqual({ cleared: false });
  });
});

describe("submit_draft", () => {
  const submit = (args = {}) => callTool("submit_draft", args, token);

  it("records one order in Neon, then empties the draft", async () => {
    const before = await orderCount();
    await add({ customer: "Karachi Foods", items: [{ product: RICE, quantity: 4 }] });
    const reply = await submit({ order_date: "2026-12-01" });
    expect(structured(reply)).toMatchObject({ customer: "Karachi Foods", total: 55, order_date: "2026-12-01" });
    expect(textOf(reply)).toContain("The draft is now empty.");
    expect(await orderCount()).toBe(before + 1);
    expect((await view()).empty).toBe(true);
  });

  it("says what is missing, and records nothing", async () => {
    const before = await orderCount();
    expect(textOf(await submit())).toContain("no draft order");
    await add({ items: [{ product: RICE, quantity: 1 }] });
    expect(textOf(await submit())).toContain("no customer yet");
    await confirmTool("clear_draft", {}, token);
    await add({ customer: "Karachi Foods" });
    expect(textOf(await submit())).toContain("no products yet");
    expect(textOf(await submit({ order_date: "2099-01-01" }))).toContain("in the future");
    expect(await orderCount()).toBe(before);
    // None of these froze the draft.
    expect(isError(await add({ items: [{ product: RICE, quantity: 1 }] }))).toBe(false);
  });

  it("two submits at the same moment record one order", async () => {
    const before = await orderCount();
    await add({ customer: "Karachi Foods", items: [{ product: RICE, quantity: 1 }] });
    const replies = await Promise.all([submit(), submit()]);
    expect(await orderCount()).toBe(before + 1);
    // The later one either finds the same order or finds the draft gone.
    const numbers = new Set(replies.filter((r) => !isError(r)).map((r) => structured(r).order_no));
    expect(numbers.size).toBe(1);
  });

  it("keeps the draft, unfrozen, when a product is no longer sold", async () => {
    const before = await orderCount();
    await me().addToDraft({ customer: { name: "Karachi Foods", email: "Karachi Foods" }, items: [{ product: "Discontinued Jam", quantity: 1 }] });
    expect((await view()).total).toBeNull();
    const reply = await submit();
    expect(isError(reply)).toBe(true);
    expect(textOf(reply)).toContain("the draft is kept");
    expect(await orderCount()).toBe(before);
    expect(await me().getDraft()).toMatchObject({ submitting: false });
  });

  it("after a lost connection the draft cannot change, and submitting again never records it twice", async () => {
    await add({ customer: "Karachi Foods", items: [{ product: RICE, quantity: 7 }] });
    const draft = (await me().getDraft()) as Draft;
    // The order was saved, but the server never heard about it: put the draft back, frozen.
    await submit();
    await stored((kv) => kv.put("draft", { ...draft, submitting: true }));
    const before = await orderCount();

    expect(textOf(await add({ items: [{ product: TEA, quantity: 1 }] }))).toContain("cannot change");
    expect(textOf(await callTool("view_draft", {}, token))).toContain("may or may not be recorded");
    expect((await view()).submit_unfinished).toBe(true);
    const again = await submit();
    expect(structured(again).already_saved).toBe(true);
    expect(await orderCount()).toBe(before);
    expect((await view()).empty).toBe(true);
  });

  it("a database failure leaves the draft frozen, and does not claim that nothing was saved", async () => {
    await add({ customer: "Karachi Foods", items: [{ product: RICE, quantity: 1 }] });
    const draft = (await me().getDraft()) as Draft;
    // A quantity Postgres cannot store makes the INSERT fail, like any other database error.
    await stored((kv) => kv.put("draft", { ...draft, items: [{ product: RICE, quantity: 1e12 }] }));
    const reply = await submit();
    expect(isError(reply)).toBe(true);
    expect(textOf(reply)).toContain("then call submit_draft again");
    expect(textOf(reply)).not.toContain("Nothing was changed");
    expect(await me().getDraft()).toMatchObject({ submitting: true });
    // Step 16: a stuck draft may hold an order that was never recorded, so it is asked about too.
    const asked = confirmationAsked(await callTool("clear_draft", {}, token));
    expect(asked?.word).toBe("clear");
    expect(await me().getDraft()).toMatchObject({ submitting: true });
    expect(textOf(await confirmTool("clear_draft", {}, token))).toContain("may already be recorded");
  });

  it("does not delete a newer draft when an old submit ends late", async () => {
    await add({ customer: "Karachi Foods", items: [{ product: RICE, quantity: 1 }] });
    const { id } = (await me().getDraft()) as Draft;
    await me().clearDraft();
    await add({ items: [{ product: TEA, quantity: 1 }] });
    await me().endSubmit(id, true);
    expect((await view()).items).toMatchObject([{ product: TEA }]);
  });
});

describe("the rate limit", () => {
  it("lets exactly 20 of 30 simultaneous calls through", async () => {
    const turns = await Promise.all(Array.from({ length: 30 }, () => me().takeWrite()));
    expect(turns.filter((t) => t.allowed)).toHaveLength(WRITE_LIMIT);
  });

  it("holds for 30 simultaneous tool calls too, and says when to try again", async () => {
    const replies = await Promise.all(Array.from({ length: 30 }, () => confirmTool("clear_draft", {}, token)));
    const refused = replies.filter(isError);
    expect(refused).toHaveLength(30 - WRITE_LIMIT);
    for (const reply of refused) expect(textOf(reply)).toMatch(/Rate limit reached.*wait \d+ second\(s\), then try again/);
  });

  it("opens again as the old writes pass out of the minute", async () => {
    const now = Date.now();
    await stored((kv) => kv.put("writes", [now - WINDOW_MS + 5_000, ...Array(WRITE_LIMIT - 1).fill(now)]));
    const turn = await me().takeWrite();
    expect(turn.allowed).toBe(false);
    if (!turn.allowed) expect(turn.retryAfterSeconds).toBeLessThanOrEqual(5);
    await stored((kv) => kv.put("writes", [now - WINDOW_MS - 1, ...Array(WRITE_LIMIT - 1).fill(now)]));
    expect((await me().takeWrite()).allowed).toBe(true);
    expect((await me().takeWrite()).allowed).toBe(false);
  });

  // Every tool that is not read-only, with arguments its schema accepts. A new write tool must be added here.
  const WRITES: Record<string, Record<string, unknown>> = {
    create_order: { customer: "Karachi Foods", items: [{ product: RICE, quantity: 1 }] },
    add_to_draft: { customer: "Karachi Foods" },
    generate_sales_report: { from: "2026-01", to: "2026-12" },
    cancel_report: { report_id: "0b8f3c1e-7a51-4d1c-9a57-000000000009" },
    start_sales_report: { year: 2026 },
    approve_report: { report_id: "0b8f3c1e-7a51-4d1c-9a57-000000000009" },
    clear_draft: {},
    submit_draft: {},
    update_company_settings: { sales_threshold: 1 },
    invite_member: { email: "limited@example.com" },
    remove_member: { email: "limited@example.com" },
    update_company_playbook: { sales_targets: ["Limited"] },
    bulk_import_orders: { csv: "customer,order_date,product,quantity\nKarachi Foods,2026-11-03,Basmati Rice 5kg,1" },
    add_policy_document: { title: "Limited", content: "1. Limited." },
    upgrade_plan: { plan: "business" },
  };

  it("guards every write tool, and no read tool", async () => {
    const tools = (await mcpRequest("tools/list", {}, { token })).result?.tools as { name: string; annotations: { readOnlyHint: boolean } }[];
    expect(tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name).sort()).toEqual(Object.keys(WRITES).sort());
    await fillLimit();
    const before = await orderCount();
    for (const [name, args] of Object.entries(WRITES)) expect(textOf(await callTool(name, args, token)), name).toContain("Rate limit reached");
    expect(await orderCount()).toBe(before);
    for (const name of ["view_draft", "list_orders", "get_company_playbook"]) expect(isError(await callTool(name, {}, token)), name).toBe(false);
  });
});

describe("the alarm", () => {
  it("rings 24 hours after the last change, and deletes everything the object kept", async () => {
    await add({ items: [{ product: RICE, quantity: 1 }] });
    const draft = (await me().getDraft()) as Draft;
    expect(await alarmOf()).toBe(draft.updatedAt + DRAFT_LIFE_MS);
    // A day later.
    await stored((kv) => {
      kv.put("draft", { ...draft, updatedAt: Date.now() - DRAFT_LIFE_MS - 1 });
      kv.put("writes", [Date.now() - DRAFT_LIFE_MS]);
    });
    // Even before the alarm rings, the old draft counts as gone.
    expect((await view()).empty).toBe(true);
    expect(await runDurableObjectAlarm(me())).toBe(true);
    expect(await stored((kv) => [...kv.list()])).toEqual([]);
    expect(await alarmOf()).toBeNull();
  });

  it("spares a draft that is still fresh, and waits again", async () => {
    await add({ items: [{ product: RICE, quantity: 1 }] });
    await runDurableObjectAlarm(me());
    expect((await view()).items).toHaveLength(1);
    expect(await alarmOf()).not.toBeNull();
  });

  it("never gives a person a fresh limit", async () => {
    await me().takeWrite();
    await fillLimit();
    await runDurableObjectAlarm(me());
    expect((await me().takeWrite()).allowed).toBe(false);
    expect(await alarmOf()).not.toBeNull();
  });
});

describe("nobody shares an object", () => {
  it("the same user id in two companies has two objects: two drafts and two limits", async () => {
    const inA = userStateOf({ orgId: "company-a", userId: "same-user" });
    const inB = userStateOf({ orgId: "company-b", userId: "same-user" });
    expect(inA.id.equals(inB.id)).toBe(false);
    await inA.addToDraft({ items: [{ product: "Only in A", quantity: 1 }] });
    for (let i = 0; i < WRITE_LIMIT; i++) await inA.takeWrite();
    expect(await inB.getDraft()).toBeNull();
    expect((await inB.takeWrite()).allowed).toBe(true);
  });

  it("one person in two companies, through the real tools: each draft stays in its own company and database", async () => {
    const boss = await createUser("Zeta");
    await makeDedicated(boss.personalOrgId);
    await testQueryIn("enterprise", "SELECT copy_demo_data($1)", [boss.personalOrgId]);
    await addMember(boss.personalOrgId, user.userId, "member");
    const inZeta = await connect(user, boss.personalOrgId);

    await add({ customer: "Karachi Foods", items: [{ product: RICE, quantity: 1 }] }, inZeta);
    expect((await view()).empty).toBe(true);
    await fillLimit();
    const before = await orderCount();
    // At the limit at home, but not in Zeta.
    const order = await callTool("submit_draft", {}, inZeta);
    expect(isError(order)).toBe(false);
    expect(await orderCount()).toBe(before);
    const [saved] = await testQueryIn("enterprise", "SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_no = $2", [boss.personalOrgId, structured(order).order_no]);
    expect(saved?.n).toBe(1);
    await removeMember(boss.personalOrgId, user.userId);
  });

  it("two people in one company have their own drafts, and extra arguments cannot reach another's", async () => {
    const colleague = await createUser("Colleague");
    await addMember(user.personalOrgId, colleague.userId, "member");
    const theirs = await connect(colleague, user.personalOrgId);
    await add({ customer: "Karachi Foods", items: [{ product: RICE, quantity: 1 }] });
    const peek = await callTool("view_draft", { userId: user.userId, orgId: user.personalOrgId, name: `org:${user.personalOrgId}:user:${user.userId}` }, theirs);
    expect(JSON.stringify(peek)).not.toContain("Karachi");
    await confirmTool("clear_draft", { userId: user.userId }, theirs);
    expect((await view()).items).toHaveLength(1);

    // Removed from the company: the draft is out of reach on the very next call.
    await removeMember(user.personalOrgId, colleague.userId);
    for (const name of ["add_to_draft", "view_draft", "clear_draft", "submit_draft"]) {
      expect((await mcpFetch("tools/call", { name, arguments: {} }, { token: theirs })).status, name).toBe(403);
    }
  });

  it("a name that belongs to another company is refused like a made-up one", async () => {
    const other = await createUser("Other");
    await testQuery("INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 900, 'Omega Secret', 'omega@secret.example', 'x')", [other.personalOrgId]);
    const theirs = textOf(await add({ customer: "Omega Secret" }));
    const madeUp = textOf(await add({ customer: "Made Up" }));
    expect(theirs.replace("Omega Secret", "#")).toBe(madeUp.replace("Made Up", "#"));
  });
});
