import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { userStateOf } from "../src/user-state";
import { addMember, callTool, connect, createUser, mcpRequest, newSignedInUser, onHand, seedInventory, textOf, type McpReply, type TestUser } from "./helpers";
import { testQuery } from "./setup";

// The core inventory tools and the screens chosen from intent: the stock table, the reorder form
// and the dashboard. Their numbers must agree with the stock ledger in Neon.

const structured = (reply: McpReply) => (reply.result?.structuredContent ?? {}) as Record<string, any>; // any: each tool's own shape
const isError = (reply: McpReply) => reply.error !== undefined || reply.result?.isError === true;
const uiOf = (reply: McpReply, tools: { name: string; _meta?: Record<string, any> }[], name: string) => tools.find((t) => t.name === name)?._meta?.ui?.resourceUri;

let manager: TestUser;
let token: string;
let staffToken: string;

/** Units on hand by the ledger, for every product: the truth the tools must match. */
const ledger = async () =>
  new Map(
    (
      await testQuery(
        "SELECT p.sku, COALESCE(sum(m.quantity), 0)::int AS n FROM products p LEFT JOIN stock_movements m USING (org_id, product_id) WHERE p.org_id = $1 GROUP BY p.sku",
        [manager.personalOrgId],
      )
    ).map((r) => [String(r.sku), Number(r.n)]),
  );

beforeAll(async () => {
  ({ user: manager, token } = await newSignedInUser("Nadia"));
  await seedInventory(manager.personalOrgId);
  const staff = await createUser("Tariq");
  await addMember(manager.personalOrgId, staff.userId, "member");
  staffToken = await connect(staff, manager.personalOrgId);
});
beforeEach(() => void vi.spyOn(env.CALL_LIMIT, "limit").mockResolvedValue({ success: true }));
beforeEach(() => runInDurableObject(userStateOf({ orgId: manager.personalOrgId, userId: manager.userId }), (_o, s) => s.storage.kv.delete("writes")));
afterEach(() => vi.restoreAllMocks());

describe("the stock table (list_products)", () => {
  it("shows every product with the ledger's numbers, and the counts add up", async () => {
    const reply = await callTool("list_products", {}, token);
    const page = structured(reply);
    expect(page.total).toBe(24);
    expect(page.products).toHaveLength(24);
    expect(page.next_offset).toBeNull();
    const truth = await ledger();
    for (const p of page.products) expect(p.on_hand, p.sku).toBe(truth.get(p.sku));
    const low = page.products.filter((p: { status: string }) => p.status === "low").length;
    expect(page.counts.low).toBe(low);
    expect(page.counts.out).toBe(page.products.filter((p: { status: string }) => p.status === "out").length);
    expect(textOf(reply)).toContain(`${page.counts.low} low`);
  });

  it("filters: low, out, a search and a supplier", async () => {
    const low = structured(await callTool("list_products", { show: "low" }, token)).products as { status: string; on_hand: number; reorder_point: number }[];
    expect(low.length).toBeGreaterThan(0);
    for (const p of low) expect(p.on_hand).toBeLessThanOrEqual(p.reorder_point);
    const out = structured(await callTool("list_products", { show: "out" }, token)).products as { sku: string }[];
    expect(out.map((p) => p.sku)).toContain("SP-SAFF");
    const rice = structured(await callTool("list_products", { search: "rice" }, token)).products as { sku: string }[];
    expect(rice.map((p) => p.sku).sort()).toEqual(["RICE-10", "RICE-5", "RICE-SELLA"]);
    const tea = structured(await callTool("list_products", { supplier: "lahore tea" }, token)).products as { supplier: string }[];
    expect(new Set(tea.map((p) => p.supplier))).toEqual(new Set(["Lahore Tea House"]));
    // A % or _ in a search is a letter, not a wildcard.
    expect(structured(await callTool("list_products", { search: "%" }, token)).products).toEqual([]);
  });

  it("is a screen: the tool points at the stock-table widget", async () => {
    const tools = (await mcpRequest("tools/list", {}, { token })).result?.tools as { name: string; _meta?: Record<string, any> }[];
    const screens = Object.fromEntries(["list_products", "open_reorder_form", "get_purchase_order", "show_inventory_dashboard"].map((n) => [n, uiOf({}, tools, n)]));
    expect(screens).toEqual({
      list_products: expect.stringContaining("stock-table"),
      open_reorder_form: expect.stringContaining("reorder-form"),
      get_purchase_order: expect.stringContaining("po-card"),
      show_inventory_dashboard: expect.stringContaining("dashboard"),
    });
  });
});

describe("one product (get_product)", () => {
  it("finds it by SKU or exact name, with supplier, recent changes and open orders", async () => {
    const bySku = structured(await callTool("get_product", { product: "rice-5" }, token));
    const byName = structured(await callTool("get_product", { product: "Basmati Rice 5kg" }, token));
    expect(bySku.sku).toBe("RICE-5");
    expect(byName.sku).toBe("RICE-5");
    expect(bySku.supplier_email).toContain("@");
    expect(bySku.recent_movements.length).toBeGreaterThan(0);
    expect(bySku.recent_movements.length).toBeLessThanOrEqual(10);
  });

  it("a wrong name is a clear, recoverable error", async () => {
    const reply = await callTool("get_product", { product: "Gold Bars" }, token);
    expect(isError(reply)).toBe(true);
    expect(textOf(reply)).toContain("Gold Bars");
    expect(textOf(reply)).toContain("list_products");
  });
});

describe("recording stock changes (update_stock)", () => {
  it("a sale takes stock out, a count sets it, and the ledger agrees", async () => {
    const start = await onHand(manager.personalOrgId, "OIL-5");
    const sold = structured(await callTool("update_stock", { product: "OIL-5", change: "sold", quantity: 3 }, staffToken));
    expect(sold).toMatchObject({ before: start, after: start - 3, recorded: true });
    const counted = structured(await callTool("update_stock", { product: "OIL-5", change: "counted", quantity: 100, note: "Shelf count" }, staffToken));
    expect(counted).toMatchObject({ before: start - 3, after: 100, recorded: true });
    const same = structured(await callTool("update_stock", { product: "OIL-5", change: "counted", quantity: 100 }, staffToken));
    expect(same).toMatchObject({ after: 100, recorded: false });
    expect(await onHand(manager.personalOrgId, "OIL-5")).toBe(100);
  });

  it("refuses to sell or write off more than is on hand, and a zero sale", async () => {
    const start = await onHand(manager.personalOrgId, "DF-CASHEW");
    const tooMany = await callTool("update_stock", { product: "DF-CASHEW", change: "sold", quantity: start + 1 }, token);
    expect(isError(tooMany)).toBe(true);
    expect(textOf(tooMany)).toContain("Nothing was recorded");
    expect(isError(await callTool("update_stock", { product: "DF-CASHEW", change: "written_off", quantity: start + 1 }, token))).toBe(true);
    expect(isError(await callTool("update_stock", { product: "DF-CASHEW", change: "sold", quantity: 0 }, token))).toBe(true);
    expect(await onHand(manager.personalOrgId, "DF-CASHEW")).toBe(start);
  });

  it("ten sales at the same moment cannot take stock below zero", async () => {
    await callTool("update_stock", { product: "DF-RAISIN", change: "counted", quantity: 5 }, token);
    await runInDurableObject(userStateOf({ orgId: manager.personalOrgId, userId: manager.userId }), (_o, s) => s.storage.kv.delete("writes"));
    const replies = await Promise.all(Array.from({ length: 10 }, () => callTool("update_stock", { product: "DF-RAISIN", change: "sold", quantity: 1 }, token)));
    expect(replies.filter((r) => !isError(r))).toHaveLength(5);
    expect(await onHand(manager.personalOrgId, "DF-RAISIN")).toBe(0);
  });
});

describe("the reorder form (open_reorder_form)", () => {
  it("suggests every product that needs reordering, enough to get back above the reorder point", async () => {
    const reply = await callTool("open_reorder_form", {}, token);
    const form = structured(reply);
    expect(form.form_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(form.suggestions.length).toBeGreaterThan(0);
    for (const s of form.suggestions as { on_hand: number; on_order: number; reorder_point: number; suggested: number }[]) {
      expect(s.on_hand + s.on_order).toBeLessThanOrEqual(s.reorder_point);
      expect(s.on_hand + s.on_order + s.suggested).toBeGreaterThan(s.reorder_point);
    }
  });

  it("sending the form twice with its id orders once", async () => {
    const form = structured(await callTool("open_reorder_form", {}, token));
    const items = (form.suggestions as { sku: string; suggested: number }[]).slice(0, 2).map((s) => ({ product: s.sku, quantity: s.suggested }));
    const first = structured(await callTool("create_purchase_orders", { items, request_key: form.form_id }, token));
    const again = await callTool("create_purchase_orders", { items, request_key: form.form_id }, token);
    expect(textOf(again)).toContain("already made from this form");
    expect(structured(again).orders.map((o: { po_no: string }) => o.po_no)).toEqual(first.orders.map((o: { po_no: string }) => o.po_no));
    // What is on order now no longer needs reordering.
    const after = structured(await callTool("open_reorder_form", {}, token)).suggestions as { sku: string }[];
    for (const item of items) expect(after.map((s) => s.sku)).not.toContain(item.product);
  });
});

describe("the catalogue (managers only)", () => {
  it("a manager adds a supplier and a product with opening stock; staff are refused", async () => {
    const supplier = await callTool("add_supplier", { name: "Quetta Fruits", email: "orders@quetta.example", lead_time_days: 9 }, token);
    expect(isError(supplier), textOf(supplier)).toBe(false);
    const product = await callTool(
      "add_product",
      { sku: "df-apricot", name: "Dried Apricots 500g", unit: "pack", supplier: "Quetta Fruits", unit_cost: 3.4, reorder_point: 10, reorder_qty: 30, opening_stock: 12 },
      token,
    );
    expect(isError(product), textOf(product)).toBe(false);
    expect(await onHand(manager.personalOrgId, "DF-APRICOT")).toBe(12);
    expect(isError(await callTool("add_supplier", { name: "Planted", email: "p@p.example" }, staffToken))).toBe(true);
    // The same SKU twice is a clear error.
    const twice = await callTool("add_product", { sku: "DF-APRICOT", name: "Again", supplier: "Quetta Fruits", unit_cost: 1, reorder_point: 1, reorder_qty: 1 }, token);
    expect(isError(twice)).toBe(true);
  });

  it("update_product changes only what is given, and shows before and after", async () => {
    const reply = structured(await callTool("update_product", { product: "TEA-KASH", reorder_point: 25 }, token));
    expect(reply.before.reorder_point).toBe(15);
    expect(reply.after).toMatchObject({ reorder_point: 25, reorder_qty: reply.before.reorder_qty, unit_cost: reply.before.unit_cost });
  });
});

describe("the dashboard (show_inventory_dashboard)", () => {
  it("builds the panels the model asks for, with numbers that match the stock table", async () => {
    const reply = await callTool(
      "show_inventory_dashboard",
      { title: "Stock this week", panels: [{ kind: "kpis" }, { kind: "chart", by: "supplier_value" }, { kind: "table", of: "low_stock" }, { kind: "my_work" }] },
      token,
    );
    expect(isError(reply), textOf(reply)).toBe(false);
    const board = structured(reply);
    expect(board.title).toBe("Stock this week");
    expect(board.panels.map((p: { kind: string }) => p.kind)).toEqual(["kpis", "bars", "table", "list"]);
    const page = structured(await callTool("list_products", {}, token));
    const value = (page.products as { stock_value: number }[]).reduce((sum, p) => sum + p.stock_value, 0);
    const bars = board.panels[1].bars as { value: number }[];
    expect(Math.round(bars.reduce((sum, b) => sum + b.value, 0))).toBe(Math.round(value));
    expect(textOf(reply).length).toBeLessThan(6_000);
  });

  it("refuses more than 4 panels", async () => {
    const panels = Array.from({ length: 5 }, () => ({ kind: "kpis" }));
    expect(isError(await callTool("show_inventory_dashboard", { title: "Too much", panels }, token))).toBe(true);
  });

  it("every table and chart kind works", async () => {
    for (const of of ["low_stock", "top_sellers", "slow_movers", "open_orders", "overdue_orders", "recent_changes"]) {
      expect(isError(await callTool("show_inventory_dashboard", { title: of, panels: [{ kind: "table", of }] }, token)), of).toBe(false);
    }
    for (const by of ["supplier_value", "weekly_sales", "weekly_receipts"]) {
      expect(isError(await callTool("show_inventory_dashboard", { title: by, panels: [{ kind: "chart", by }] }, token)), by).toBe(false);
    }
  });
});
