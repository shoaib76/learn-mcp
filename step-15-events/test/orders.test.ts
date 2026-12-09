import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/tenant";
import { callTool, newSignedInUser, textOf, type McpReply, type TestUser } from "./helpers";
import { testDatabase, testQuery } from "./setup";

// The tests for the step 6 tools: list_orders (filters and cursor paging),
// get_order, get_sales_summary and create_order (a write in one transaction).
// They run as stockroom_app, so row-level security is on, as in production.

const structured = (reply: McpReply) => (reply.result?.structuredContent ?? {}) as Record<string, any>; // any: each tool's own shape
const isError = (reply: McpReply) => reply.error !== undefined || reply.result?.isError === true;

async function seed(orgId: string): Promise<void> {
  await testQuery("SELECT copy_demo_data($1)", [orgId]);
}

async function orderCount(orgId: string): Promise<number> {
  const [row] = await testQuery("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]);
  return Number(row?.n);
}

describe("list_orders", () => {
  let user: TestUser;
  let token: string;

  beforeAll(async () => {
    ({ user, token } = await newSignedInUser("Hina"));
    await seed(user.personalOrgId);
  });

  it("shows the newest orders first, with the total count on the first page and a cursor", async () => {
    const reply = await callTool("list_orders", {}, token);
    const page = structured(reply);
    expect(page.orders).toHaveLength(20);
    expect(page.matching.orders).toBe(244);
    expect(page.orders[0].order_no).toBe("SO-0244");
    expect(typeof page.next_cursor).toBe("string");
    expect(textOf(reply)).toContain("244 order(s) match");
    expect(textOf(reply)).toContain(page.next_cursor);
  });

  it("pages through every order once, with no order repeated or skipped", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = structured(await callTool("list_orders", { limit: 50, ...(cursor ? { cursor } : {}) }, token));
      seen.push(...page.orders.map((o: { order_no: string }) => o.order_no));
      cursor = page.next_cursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(pages).toBe(5);
    expect(seen).toHaveLength(244);
    expect(new Set(seen).size).toBe(244);
  });

  it("filters by customer (part of the name, any case)", async () => {
    const page = structured(await callTool("list_orders", { customer: "KARACHI", limit: 50 }, token));
    const [expected] = await testQuery(
      "SELECT count(*)::int AS n FROM orders o JOIN customers c USING (org_id, customer_id) WHERE o.org_id = $1 AND c.name = 'Karachi Foods'",
      [user.personalOrgId],
    );
    expect(page.matching.orders).toBe(expected?.n);
    expect(page.orders.every((o: { customer: string }) => o.customer === "Karachi Foods")).toBe(true);
  });

  it("filters by product and by dates", async () => {
    const page = structured(await callTool("list_orders", { product: "basmati", from: "2026-11-01", to: "2026-11-30" }, token));
    expect(page.matching.orders).toBeGreaterThan(0);
    for (const order of page.orders as { order_no: string; order_date: string }[]) {
      expect(order.order_date >= "2026-11-01" && order.order_date <= "2026-11-30").toBe(true);
      const detail = structured(await callTool("get_order", { order_no: order.order_no }, token));
      expect(detail.lines.some((l: { product: string }) => l.product === "Basmati Rice 5kg")).toBe(true);
    }
  });

  it("treats % and _ in a filter as plain characters, not wildcards", async () => {
    const page = structured(await callTool("list_orders", { customer: "%" }, token));
    expect(page.matching.orders).toBe(0);
  });

  it("refuses a made-up cursor with advice", async () => {
    for (const cursor of ["abc", "orders1.!!!", `orders1.${btoa("2026-01-01|1; DROP TABLE orders")}`]) {
      const reply = await callTool("list_orders", { cursor }, token);
      expect(isError(reply)).toBe(true);
      expect(textOf(reply)).toContain("Leave cursor out");
    }
  });
});

describe("get_order and get_sales_summary", () => {
  let user: TestUser;
  let token: string;

  beforeAll(async () => {
    ({ user, token } = await newSignedInUser("Faisal"));
    await seed(user.personalOrgId);
  });

  it("get_order shows one order with its lines and a correct total", async () => {
    const order = structured(await callTool("get_order", { order_no: "so-0244" }, token));
    expect(order.order_no).toBe("SO-0244");
    expect(order.lines.length).toBeGreaterThan(0);
    const sum = order.lines.reduce((total: number, l: { line_total: number }) => total + l.line_total, 0);
    expect(order.total).toBeCloseTo(sum, 2);
  });

  it("get_order says clearly when there is no such order", async () => {
    const reply = await callTool("get_order", { order_no: "SO-9999" }, token);
    expect(isError(reply)).toBe(true);
    expect(textOf(reply)).toBe("No order SO-9999 was found in your company. Check the order number, or use list_orders to find it.");
  });

  it.each(["month", "product", "customer"])("get_sales_summary by %s gives totals and rows", async (group_by) => {
    const summary = structured(await callTool("get_sales_summary", { group_by }, token));
    expect(summary.totals.orders).toBe(244);
    expect(summary.rows.length).toBeGreaterThan(0);
  });

  it("get_sales_summary totals match the sum of all order lines", async () => {
    const summary = structured(await callTool("get_sales_summary", { group_by: "month", from: "2026-01-01", to: "2026-12-31", limit: 50 }, token));
    const [expected] = await testQuery(
      `SELECT round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
         FROM orders o JOIN order_items i USING (org_id, order_id)
        WHERE o.org_id = $1 AND o.order_date BETWEEN '2026-01-01' AND '2026-12-31'`,
      [user.personalOrgId],
    );
    expect(summary.totals.revenue).toBeCloseTo(Number(expected?.revenue), 2);
    const monthly = summary.rows.reduce((total: number, r: { revenue: number }) => total + r.revenue, 0);
    expect(monthly).toBeCloseTo(Number(expected?.revenue), 1);
  });
});

describe("create_order", () => {
  let user: TestUser;
  let token: string;

  beforeAll(async () => {
    ({ user, token } = await newSignedInUser("Zara"));
    await seed(user.personalOrgId);
  });

  it("saves the order and its lines, with the next order number and today's list prices", async () => {
    const reply = await callTool(
      "create_order",
      { customer: "karachi foods", items: [{ product: "Basmati Rice 5kg", quantity: 4 }, { product: "black tea 950g", quantity: 1 }], order_date: "2026-12-01" },
      token,
    );
    expect(isError(reply)).toBe(false);
    const order = structured(reply);
    expect(order.order_no).toBe("SO-0245");
    expect(order.customer).toBe("Karachi Foods");
    expect(order.lines).toHaveLength(2);
    expect(order.lines[0]).toMatchObject({ product: "Basmati Rice 5kg", quantity: 4, unit_price: 13.75, line_total: 55 });
    expect(textOf(reply)).toContain("Saved. Order SO-0245");
    // It is really in the database, and list_orders shows it first.
    const [saved] = await testQuery(
      "SELECT count(*)::int AS lines FROM order_items i JOIN orders o USING (org_id, order_id) WHERE o.org_id = $1 AND o.order_no = 'SO-0245'",
      [user.personalOrgId],
    );
    expect(saved?.lines).toBe(2);
    const page = structured(await callTool("list_orders", { limit: 1 }, token));
    expect(page.orders[0].order_no).toBe("SO-0245");
  });

  it("refuses an unknown product, and saves nothing", async () => {
    const before = await orderCount(user.personalOrgId);
    const reply = await callTool("create_order", { customer: "Karachi Foods", items: [{ product: "Basmati Rice 5kg", quantity: 1 }, { product: "Gold Bars", quantity: 1 }] }, token);
    expect(isError(reply)).toBe(true);
    expect(textOf(reply)).toContain('No product called "Gold Bars"');
    expect(textOf(reply)).toContain("Nothing was saved.");
    expect(await orderCount(user.personalOrgId)).toBe(before);
  });

  it("refuses an unknown customer, a repeated product, a future date and a bad quantity", async () => {
    const unknown = await callTool("create_order", { customer: "Nobody Ltd", items: [{ product: "Basmati Rice 5kg", quantity: 1 }] }, token);
    expect(textOf(unknown)).toContain('No customer called "Nobody Ltd"');
    const twice = await callTool(
      "create_order",
      { customer: "Karachi Foods", items: [{ product: "Basmati Rice 5kg", quantity: 1 }, { product: "basmati rice 5kg", quantity: 2 }] },
      token,
    );
    expect(textOf(twice)).toContain("more than once");
    const future = await callTool("create_order", { customer: "Karachi Foods", items: [{ product: "Basmati Rice 5kg", quantity: 1 }], order_date: "2099-01-01" }, token);
    expect(textOf(future)).toContain("in the future");
    const zero = await callTool("create_order", { customer: "Karachi Foods", items: [{ product: "Basmati Rice 5kg", quantity: 0 }] }, token);
    expect(isError(zero)).toBe(true);
  });

  it("gives different order numbers to orders made at the same moment", async () => {
    const replies = await Promise.all(
      [1, 2, 3].map((quantity) => callTool("create_order", { customer: "Lahore Mart", items: [{ product: "Basmati Rice 5kg", quantity }] }, token)),
    );
    const numbers = replies.map((r) => structured(r).order_no);
    expect(new Set(numbers).size).toBe(3);
  });

  it("is all or nothing: when the work fails half-way, the transaction undoes the first write", async () => {
    const before = await orderCount(user.personalOrgId);
    await expect(
      forTenant(testDatabase, { orgId: user.personalOrgId }, async (query) => {
        await query("INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'SO-HALF', 1, '2026-12-01')", [user.personalOrgId]);
        throw new Error("the second write failed");
      }),
    ).rejects.toThrow("the second write failed");
    expect(await orderCount(user.personalOrgId)).toBe(before);
  });
});
