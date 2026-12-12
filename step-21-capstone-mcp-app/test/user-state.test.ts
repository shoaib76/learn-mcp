import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DRAFT_LIFE_MS, userStateOf, WINDOW_MS, WRITE_LIMIT, type Draft } from "../src/user-state";
import { addMember, callTool, confirmationAsked, confirmTool, connect, createUser, mcpFetch, mcpRequest, newSignedInUser, removeMember, seedInventory, textOf, type McpReply, type TestUser } from "./helpers";
import { testQuery } from "./setup";

// Extra B: the purchase-order draft and the write limit, which live in a Durable Object.

const structured = (reply: McpReply) => (reply.result?.structuredContent ?? {}) as Record<string, any>; // any: each tool's own shape
const isError = (reply: McpReply) => reply.error !== undefined || reply.result?.isError === true;

const RICE = "RICE-5"; // 9.50 a bag, Punjab Rice Mills
const TEA = "TEA-950"; // 6.20 a pack, Lahore Tea House

let user: TestUser;
let token: string;

const me = () => userStateOf({ orgId: user.personalOrgId, userId: user.userId });
const add = (args: Record<string, unknown>, t = token) => callTool("add_to_po_draft", args, t);
const view = async (t = token) => structured(await callTool("view_po_draft", {}, t));
const poCount = async (orgId = user.personalOrgId) => Number((await testQuery("SELECT count(*)::int AS n FROM purchase_orders WHERE org_id = $1", [orgId]))[0]?.n);

/** Looks at, or changes, what the object has stored. */
const stored = <T>(work: (kv: DurableObjectState["storage"]["kv"]) => T) => runInDurableObject(me(), (_object, state) => work(state.storage.kv));
const alarmOf = () => runInDurableObject(me(), (_object, state) => state.storage.getAlarm());
const fillLimit = () => stored((kv) => kv.put("writes", Array(WRITE_LIMIT).fill(Date.now())));

beforeAll(async () => {
  ({ user, token } = await newSignedInUser("Dina"));
  await seedInventory(user.personalOrgId);
});

// Each test starts with no draft and no counted writes.
beforeEach(() => runInDurableObject(me(), (_object, state) => state.storage.deleteAll()));
// This file makes well over 100 calls in 10 seconds as one person, so the call limit is
// switched off here. It has its own tests in test/rate-limit.test.ts.
beforeEach(() => void vi.spyOn(env.CALL_LIMIT, "limit").mockResolvedValue({ success: true }));
afterEach(() => vi.restoreAllMocks());

describe("confirming clear_po_draft", () => {
  it("a confirmation stops working when items are added after the person saw the draft", async () => {
    await add({ items: [{ product: RICE, quantity: 1 }] });
    const asked = confirmationAsked(await callTool("clear_po_draft", {}, token))!;
    expect(asked.word).toBe("clear");
    await add({ items: [{ product: RICE, quantity: 8 }] });
    const reply = await callTool("clear_po_draft", { confirmation: { token: asked.token, typed: "clear" } }, token);
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("made for another action");
    expect((await view()).items).toMatchObject([{ quantity: 9 }]);
  });
});

describe("building a draft over several calls", () => {
  it("remembers the products by SKU, adds quantities up, prices them today, and orders nothing", async () => {
    const before = await poCount();
    await add({ items: [{ product: RICE, quantity: 2 }] });
    const reply = await add({ items: [{ product: "basmati rice 5kg", quantity: 3 }, { product: TEA, quantity: 1 }], note: "Before Eid" });
    expect(structured(reply)).toMatchObject({
      note: "Before Eid",
      items: [
        { sku: TEA, supplier: "Lahore Tea House", quantity: 1, unit_cost: 6.2 },
        { sku: RICE, supplier: "Punjab Rice Mills", quantity: 5, unit_cost: 9.5, line_total: 47.5 },
      ],
      total: 53.7,
    });
    expect(await view()).toEqual(structured(reply));
    expect(await poCount()).toBe(before);
  });

  it("refuses wrong products at once, and leaves the draft as it was", async () => {
    await add({ items: [{ product: RICE, quantity: 1 }] });
    const product = await add({ items: [{ product: TEA, quantity: 1 }, { product: "Gold Bars", quantity: 1 }] });
    const nothing = await add({});
    for (const reply of [product, nothing]) {
      expect(isError(reply)).toBe(true);
      expect(textOf(reply)).toContain("The draft was not changed.");
    }
    expect((await view()).items).toHaveLength(1);
  });

  it("refuses too many units, and too many products", async () => {
    await add({ items: [{ product: RICE, quantity: 99_999 }] });
    expect(textOf(await add({ items: [{ product: RICE, quantity: 2 }] }))).toContain("over 100000 units");
    const many = Array.from({ length: 31 }, (_, i) => ({ product: `SKU-${i}`, quantity: 1 }));
    expect(await me().addToDraft({ items: many })).toMatchObject({ ok: false });
    expect((await view()).items).toMatchObject([{ sku: RICE, quantity: 99_999 }]);
  });

  it("keeps every product when calls arrive at the same moment", async () => {
    await Promise.all(Array.from({ length: 10 }, () => add({ items: [{ product: RICE, quantity: 1 }] })));
    expect((await view()).items).toMatchObject([{ sku: RICE, quantity: 10 }]);
  });

  it("clear_po_draft empties it, and view_po_draft says so", async () => {
    await add({ items: [{ product: RICE, quantity: 1 }] });
    expect(structured(await confirmTool("clear_po_draft", {}, token))).toEqual({ cleared: true });
    expect(await view()).toMatchObject({ empty: true, items: [], total: 0, submit_unfinished: false });
    expect(structured(await confirmTool("clear_po_draft", {}, token))).toEqual({ cleared: false });
  });
});

describe("submit_po_draft", () => {
  const submit = () => callTool("submit_po_draft", {}, token);

  it("makes one purchase order per supplier in Neon, then empties the draft", async () => {
    const before = await poCount();
    await add({ items: [{ product: RICE, quantity: 4 }, { product: TEA, quantity: 10 }, { product: "RICE-10", quantity: 1 }] });
    const reply = await submit();
    const orders = structured(reply).orders as { supplier: string; status: string; total: number }[];
    expect(orders.map((o) => [o.supplier, o.status, o.total]).sort()).toEqual([
      ["Lahore Tea House", "awaiting_approval", 62],
      ["Punjab Rice Mills", "awaiting_approval", 56],
    ]);
    expect(textOf(reply)).toContain("The draft is now empty.");
    expect(await poCount()).toBe(before + 2);
    expect((await view()).empty).toBe(true);
  });

  it("says what is missing, and orders nothing", async () => {
    const before = await poCount();
    expect(textOf(await submit())).toContain("no draft");
    await stored((kv) => kv.put("draft", { id: crypto.randomUUID(), items: [], updatedAt: Date.now(), submitting: false } satisfies Draft));
    expect(textOf(await submit())).toContain("no products");
    expect(await poCount()).toBe(before);
    expect(isError(await add({ items: [{ product: RICE, quantity: 1 }] }))).toBe(false);
  });

  it("two submits at the same moment make the orders once", async () => {
    const before = await poCount();
    await add({ items: [{ product: RICE, quantity: 1 }] });
    const replies = await Promise.all([submit(), submit()]);
    expect(await poCount()).toBe(before + 1);
    const numbers = new Set(replies.filter((r) => !isError(r)).flatMap((r) => (structured(r).orders as { po_no: string }[]).map((o) => o.po_no)));
    expect(numbers.size).toBe(1);
  });

  it("keeps the draft, unfrozen, when a product is no longer in the catalogue", async () => {
    const before = await poCount();
    await me().addToDraft({ items: [{ product: "DISCONTINUED", quantity: 1 }] });
    expect((await view()).total).toBeNull();
    const reply = await submit();
    expect(isError(reply)).toBe(true);
    expect(textOf(reply)).toContain("the draft is kept");
    expect(await poCount()).toBe(before);
    expect(await me().getDraft()).toMatchObject({ submitting: false });
  });

  it("after a lost connection the draft cannot change, and submitting again never orders twice", async () => {
    await add({ items: [{ product: RICE, quantity: 7 }] });
    const draft = (await me().getDraft()) as Draft;
    // The orders were saved, but the server never heard about it: put the draft back, frozen.
    const first = await submit();
    await stored((kv) => kv.put("draft", { ...draft, submitting: true }));
    const before = await poCount();

    expect(textOf(await add({ items: [{ product: TEA, quantity: 1 }] }))).toContain("cannot change");
    expect(textOf(await callTool("view_po_draft", {}, token))).toContain("may or may not exist");
    expect((await view()).submit_unfinished).toBe(true);
    const again = await submit();
    expect(structured(again).orders).toEqual((structured(first).orders as object[]).map((o) => ({ ...o, is_new: false })));
    expect(await poCount()).toBe(before);
    expect((await view()).empty).toBe(true);
  });

  it("a database failure leaves the draft frozen, and does not claim that nothing was ordered", async () => {
    await add({ items: [{ product: RICE, quantity: 1 }] });
    // The database fails on the INSERT, as it might after a lost connection.
    const fetch = env.TEST_PG.fetch.bind(env.TEST_PG);
    vi.spyOn(env.TEST_PG, "fetch").mockImplementation(async (input, init) => {
      if (typeof init?.body === "string" && init.body.includes("INSERT INTO purchase_orders")) return Response.json({ error: "connection lost" }, { status: 500 });
      return fetch(input, init);
    });
    const reply = await submit();
    vi.mocked(env.TEST_PG.fetch).mockRestore();
    expect(isError(reply)).toBe(true);
    expect(textOf(reply)).toContain("Call submit_po_draft again");
    expect(textOf(reply)).not.toContain("Nothing was ordered");
    expect(await me().getDraft()).toMatchObject({ submitting: true });
    // A stuck draft may hold orders that were never made, so clearing it is asked about too.
    const asked = confirmationAsked(await callTool("clear_po_draft", {}, token));
    expect(asked?.word).toBe("clear");
    expect(await me().getDraft()).toMatchObject({ submitting: true });
    expect(textOf(await confirmTool("clear_po_draft", {}, token))).toContain("check list_purchase_orders");
  });

  it("does not delete a newer draft when an old submit ends late", async () => {
    await add({ items: [{ product: RICE, quantity: 1 }] });
    const { id } = (await me().getDraft()) as Draft;
    await me().clearDraft();
    await add({ items: [{ product: TEA, quantity: 1 }] });
    await me().endSubmit(id, true);
    expect((await view()).items).toMatchObject([{ sku: TEA }]);
  });
});

describe("the rate limit", () => {
  it("lets exactly 20 of 30 simultaneous calls through", async () => {
    const turns = await Promise.all(Array.from({ length: 30 }, () => me().takeWrite()));
    expect(turns.filter((t) => t.allowed)).toHaveLength(WRITE_LIMIT);
  });

  it("holds for 30 simultaneous tool calls too, and says when to try again", async () => {
    const replies = await Promise.all(Array.from({ length: 30 }, () => confirmTool("clear_po_draft", {}, token)));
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
    update_stock: { product: RICE, change: "sold", quantity: 1 },
    create_purchase_orders: { items: [{ product: RICE, quantity: 1 }] },
    approve_purchase_order: { po_no: "PO-1001" },
    reject_purchase_order: { po_no: "PO-1001", reason: "Limited" },
    cancel_purchase_order: { po_no: "PO-1001", reason: "Limited" },
    confirm_delivery: { po_no: "PO-1001" },
    add_to_po_draft: { items: [{ product: RICE, quantity: 1 }] },
    clear_po_draft: {},
    submit_po_draft: {},
    add_supplier: { name: "Limited Supplies", email: "limited@example.com" },
    add_product: { sku: "LIMITED", name: "Limited", supplier: "Indus Oils", unit_cost: 1, reorder_point: 1, reorder_qty: 1 },
    update_product: { product: RICE, reorder_point: 41 },
    update_company_settings: { auto_approve_below: 1 },
    invite_member: { email: "limited@example.com" },
    remove_member: { email: "limited@example.com" },
    upgrade_plan: { plan: "business" },
  };

  it("guards every write tool, and no read tool", async () => {
    const tools = (await mcpRequest("tools/list", {}, { token })).result?.tools as { name: string; annotations: { readOnlyHint: boolean } }[];
    expect(tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name).sort()).toEqual(Object.keys(WRITES).sort());
    await fillLimit();
    const before = await poCount();
    const [stock] = await testQuery("SELECT count(*)::int AS n FROM stock_movements WHERE org_id = $1", [user.personalOrgId]);
    for (const [name, args] of Object.entries(WRITES)) expect(textOf(await callTool(name, args, token)), name).toContain("Rate limit reached");
    expect(await poCount()).toBe(before);
    expect((await testQuery("SELECT count(*)::int AS n FROM stock_movements WHERE org_id = $1", [user.personalOrgId]))[0]?.n).toBe(stock?.n);
    for (const name of ["view_po_draft", "list_products", "list_purchase_orders"]) expect(isError(await callTool(name, {}, token)), name).toBe(false);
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
    await inA.addToDraft({ items: [{ product: "ONLY-A", quantity: 1 }] });
    for (let i = 0; i < WRITE_LIMIT; i++) await inA.takeWrite();
    expect(await inB.getDraft()).toBeNull();
    expect((await inB.takeWrite()).allowed).toBe(true);
  });

  it("one person in two companies, through the real tools: each draft stays in its own company", async () => {
    const boss = await createUser("Zeta");
    await seedInventory(boss.personalOrgId);
    await addMember(boss.personalOrgId, user.userId, "member");
    const inZeta = await connect(user, boss.personalOrgId);

    await add({ items: [{ product: RICE, quantity: 1 }] }, inZeta);
    expect((await view()).empty).toBe(true);
    await fillLimit();
    const before = await poCount();
    const beforeZeta = await poCount(boss.personalOrgId);
    // At the limit at home, but not in Zeta.
    const order = await callTool("submit_po_draft", {}, inZeta);
    expect(isError(order)).toBe(false);
    expect(await poCount()).toBe(before);
    expect(await poCount(boss.personalOrgId)).toBe(beforeZeta + 1);
    await removeMember(boss.personalOrgId, user.userId);
  });

  it("two people in one company have their own drafts, and extra arguments cannot reach another's", async () => {
    const colleague = await createUser("Colleague");
    await addMember(user.personalOrgId, colleague.userId, "member");
    const theirs = await connect(colleague, user.personalOrgId);
    await add({ items: [{ product: RICE, quantity: 1 }] });
    const peek = await callTool("view_po_draft", { userId: user.userId, orgId: user.personalOrgId, name: `org:${user.personalOrgId}:user:${user.userId}` }, theirs);
    expect(JSON.stringify(peek)).not.toContain(RICE);
    await confirmTool("clear_po_draft", { userId: user.userId }, theirs);
    expect((await view()).items).toHaveLength(1);

    // Removed from the company: the draft is out of reach on the very next call.
    await removeMember(user.personalOrgId, colleague.userId);
    for (const name of ["add_to_po_draft", "view_po_draft", "clear_po_draft", "submit_po_draft"]) {
      expect((await mcpFetch("tools/call", { name, arguments: {} }, { token: theirs })).status, name).toBe(403);
    }
  });

  it("a product that belongs to another company is refused like a made-up one", async () => {
    const other = await createUser("Other");
    await seedInventory(other.personalOrgId);
    await testQuery(
      "INSERT INTO products (org_id, product_id, sku, name, supplier_id, unit_cost, reorder_point, reorder_qty) VALUES ($1, 90, 'OMEGA-SECRET', 'Omega Secret', 1, 1, 1, 1)",
      [other.personalOrgId],
    );
    const theirs = textOf(await add({ items: [{ product: "OMEGA-SECRET", quantity: 1 }] }));
    const madeUp = textOf(await add({ items: [{ product: "MADE-UP", quantity: 1 }] }));
    expect(theirs.replace("OMEGA-SECRET", "#")).toBe(madeUp.replace("MADE-UP", "#"));
  });
});
