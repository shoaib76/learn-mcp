import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { roleCheck, TENANT_TABLES } from "../scripts/role-check";
import { forTenant } from "../src/tenant";
import { callTool, newSignedInUser, textOf, type McpReply, type TestUser } from "./helpers";
import { setWorkerRole, testDatabase, testQuery, type TestRole } from "./setup";

// The data matrix (book lesson 19.12): act as one company against EVERY table
// and EVERY tool, and find nothing of another company's.
//
// Two companies, A and B. Both get the sample inventory, and each also gets a few
// rows with names that exist nowhere else (its "markers"), in every table.
// If any of B's markers ever reaches A, isolation is broken.
//
//   1. Reads, table by table, as stockroom_app: no company set -> no rows;
//      company A set -> only A's rows.
//   2. Writes that must be refused or change nothing.
//   3. One shared connection, many transactions: the company never carries over.
//   4. The role check: nothing can skip row-level security.
//   5. Every tool, as A, twice: with row-level security on (production), and
//      with it off (only the code's own WHERE org_id = $1). Each guard alone
//      must keep B's rows out. Plus identical "not found" answers.

const A_MARK = { supplier: "Alpha Own Supplies", email: "own@alpha.example", sku: "ALPHA-OWN", product: "Alpha Own Cardamom 50g", po: 1900, note: "Alpha own note" };
const B_MARK = { supplier: "Zeta Secret Supplies", email: "secret@zeta.example", sku: "ZETA-SECRET", product: "Zeta Secret Saffron 1g", po: 1901, note: "Zeta secret note" };
const B_STRINGS = [B_MARK.supplier, B_MARK.email, B_MARK.sku, B_MARK.product, B_MARK.note, "PO-1901", "Zeta", "zeta"];

/** Adds a company's marker rows to every table, as the owner (who skips RLS). */
async function addMarkers(orgId: string, userId: string, m: typeof A_MARK): Promise<void> {
  await testQuery("INSERT INTO suppliers (org_id, supplier_id, name, email, lead_time_days, terms) VALUES ($1, 90, $2, $3, 3, $4)", [orgId, m.supplier, m.email, `${m.note} terms`]);
  await testQuery(
    "INSERT INTO products (org_id, product_id, sku, name, unit, supplier_id, unit_cost, reorder_point, reorder_qty) VALUES ($1, 90, $2, $3, 'jar', 90, 9.5, 10, 20)",
    [orgId, m.sku, m.product],
  );
  // Low on purpose (2 on hand, reorder at 10), so it is on the stock table, the reorder form and the dashboard.
  await testQuery("INSERT INTO stock_movements (org_id, product_id, kind, quantity, note, created_by) VALUES ($1, 90, 'opening', 5, $2, $3)", [orgId, m.note, userId]);
  await testQuery("INSERT INTO stock_movements (org_id, product_id, kind, quantity, note, created_by) VALUES ($1, 90, 'sold', -3, $2, $3)", [orgId, m.note, userId]);
  // An open purchase order that is overdue, so it is on every list of orders.
  await testQuery(
    "INSERT INTO purchase_orders (org_id, po_id, supplier_id, status, note, created_by, decided_by, decided_at, sent_at, expected_by) VALUES ($1, $2, 90, 'sent', $3, $4, $4, now(), now(), current_date - 2)",
    [orgId, m.po, m.note, userId],
  );
  await testQuery("INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, 1, 90, 7, 9.5)", [orgId, m.po]);
  await testQuery("INSERT INTO company_settings (org_id, currency, auto_approve_below) VALUES ($1, 'EUR', 0)", [orgId]);
  await testQuery("INSERT INTO company_billing (org_id, plan_id, status) VALUES ($1, 'business', 'active') ON CONFLICT (org_id) DO NOTHING", [orgId]);
  await testQuery("INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, $2, 'team', $3)", [orgId, `cs_test_${m.sku}`, userId]);
  await testQuery("INSERT INTO stripe_events (org_id, event_id, type, created_at, outcome) VALUES ($1, $2, 'checkout.session.completed', now(), 'applied')", [orgId, `evt_${m.sku}`]);
}

let a: TestUser;
let aToken: string;
let b: TestUser;
let bToken: string;

beforeAll(async () => {
  ({ user: a, token: aToken } = await newSignedInUser("Alpha"));
  ({ user: b, token: bToken } = await newSignedInUser("Zeta"));
  for (const [user, marks] of [[a, A_MARK], [b, B_MARK]] as const) {
    await testQuery("SELECT copy_demo_data($1)", [user.personalOrgId]);
    await addMarkers(user.personalOrgId, user.userId, marks);
  }
});

afterAll(() => setWorkerRole("stockroom_app"));

/** Runs SQL as stockroom_app inside one transaction, with company `orgId` set (or none). */
function asConnector<T>(orgId: string | null, work: Parameters<typeof testDatabase.transaction<T>>[0]): Promise<T> {
  setWorkerRole("stockroom_app");
  if (orgId === null) return testDatabase.transaction(work);
  return forTenant(testDatabase, { orgId }, work);
}

describe("1. reads, table by table, as stockroom_app", () => {
  it.each(TENANT_TABLES)("%s: no company set gives no rows", async (table) => {
    const [row] = await asConnector(null, (q) => q(`SELECT count(*)::int AS n FROM ${table}`, []));
    expect(row?.n).toBe(0);
  });

  it.each(TENANT_TABLES)("%s: with company A set, every row is A's, and all of A's rows are there", async (table) => {
    const [seen] = await asConnector(a.personalOrgId, (q) =>
      q(`SELECT count(*)::int AS total, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM ${table}`, [a.personalOrgId]),
    );
    const [owner] = await testQuery(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [a.personalOrgId]);
    expect(seen?.others).toBe(0);
    expect(seen?.total).toBe(owner?.n);
    expect(Number(seen?.total)).toBeGreaterThan(0);
  });

  it("asking for B's rows by name, with A set, finds nothing", async () => {
    const [row] = await asConnector(a.personalOrgId, (q) =>
      q("SELECT (SELECT count(*) FROM suppliers WHERE org_id = $1 OR email = $2) + (SELECT count(*) FROM products WHERE sku = $3) AS n", [b.personalOrgId, B_MARK.email, B_MARK.sku]),
    );
    expect(Number(row?.n)).toBe(0);
  });
});

describe("2. writes that must be refused or change nothing", () => {
  const refused = (work: (q: (sql: string, params: unknown[]) => Promise<unknown>) => Promise<unknown>) => expect(asConnector(a.personalOrgId, work)).rejects.toThrow();

  it("A cannot insert a row for B (WITH CHECK) in any business table", async () => {
    const B = b.personalOrgId;
    await refused((q) => q("INSERT INTO suppliers (org_id, supplier_id, name, email) VALUES ($1, 99, 'Planted', 'p@p.example')", [B]));
    await refused((q) => q("INSERT INTO products (org_id, product_id, sku, name, supplier_id, unit_cost, reorder_point, reorder_qty) VALUES ($1, 99, 'PLANT', 'Planted', 1, 1, 1, 1)", [B]));
    await refused((q) => q("INSERT INTO stock_movements (org_id, product_id, kind, quantity) VALUES ($1, 1, 'opening', 999)", [B]));
    await refused((q) => q("INSERT INTO purchase_orders (org_id, po_id, supplier_id, created_by) VALUES ($1, 1999, 1, 'x')", [B]));
    await refused((q) => q("INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, 9, 1, 1, 1)", [B, B_MARK.po]));
    await refused((q) => q("INSERT INTO company_settings (org_id) VALUES ($1 || 'x')", [B]));
    await refused((q) => q("INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, 'cs_planted', 'team', 'x')", [B]));
    await expect(asConnector(a.personalOrgId, (q) => q("INSERT INTO suppliers (org_id, supplier_id, name, email) VALUES ($1, 99, 'Planted', 'p@p.example')", [B]))).rejects.toThrow(
      /row-level security/,
    );
  });

  it("A cannot move one of its own rows over to B (WITH CHECK on UPDATE)", async () => {
    await expect(asConnector(a.personalOrgId, (q) => q("UPDATE suppliers SET org_id = $1 WHERE org_id = $2 AND supplier_id = 90", [b.personalOrgId, a.personalOrgId]))).rejects.toThrow(
      /row-level security/,
    );
  });

  it("A's updates of B's rows change nothing, and the connector may not delete at all", async () => {
    const changed = await asConnector(a.personalOrgId, async (q) => [
      ...(await q("UPDATE suppliers SET terms = 'Hacked' WHERE org_id = $1 RETURNING 1", [b.personalOrgId])),
      ...(await q("UPDATE purchase_orders SET status = 'cancelled' WHERE po_id = $1 RETURNING 1", [B_MARK.po])),
    ]);
    expect(changed).toEqual([]);
    await refused((q) => q("DELETE FROM purchase_orders WHERE po_id = $1", [B_MARK.po]));
    const [still] = await testQuery("SELECT terms FROM suppliers WHERE org_id = $1 AND supplier_id = 90", [b.personalOrgId]);
    expect(still?.terms).toBe(`${B_MARK.note} terms`);
  });

  it("the stock ledger is append-only: no update, no delete, even of A's own rows", async () => {
    await refused((q) => q("UPDATE stock_movements SET quantity = 1000 WHERE org_id = $1", [a.personalOrgId]));
    await refused((q) => q("DELETE FROM stock_movements WHERE org_id = $1", [a.personalOrgId]));
  });

  it("A's purchase order cannot point at B's product (the company is part of the foreign key)", async () => {
    // Product 91 exists only in company B. (Added first: the test Postgres has one connection.)
    await testQuery(
      "INSERT INTO products (org_id, product_id, sku, name, supplier_id, unit_cost, reorder_point, reorder_qty) VALUES ($1, 91, 'ONLY-B', 'Only B', 90, 1, 1, 1) ON CONFLICT DO NOTHING",
      [b.personalOrgId],
    );
    await expect(
      asConnector(a.personalOrgId, (q) => q("INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, 9, 91, 1, 1)", [a.personalOrgId, A_MARK.po])),
    ).rejects.toThrow(/foreign key/);
  });

  it("the connector cannot TRUNCATE, change the schema or run the owner's function", async () => {
    await refused((q) => q("TRUNCATE purchase_orders CASCADE", []));
    await refused((q) => q("CREATE TABLE public.sneaky (x int)", []));
    await refused((q) => q("ALTER TABLE products DISABLE ROW LEVEL SECURITY", []));
    await refused((q) => q("SELECT copy_demo_data('stolen')", []));
    await refused((q) => q("SELECT count(*) FROM schema_migrations", []));
  });
});

describe("3. one shared connection, many transactions", () => {
  it("never carries a company over to the next transaction", async () => {
    // PGlite is one connection, like one pooled Hyperdrive connection lent out again and again.
    for (let i = 0; i < 40; i++) {
      const orgId = i % 2 === 0 ? a.personalOrgId : b.personalOrgId;
      const rows = await asConnector(orgId, (q) => q("SELECT DISTINCT org_id FROM products", []));
      expect(rows.map((r) => r.org_id)).toEqual([orgId]);
    }
    const [after] = await asConnector(null, (q) => q("SELECT count(*)::int AS n FROM products", []));
    expect(after?.n).toBe(0);
  });

  it("forTenant refuses a blank company", async () => {
    await expect(forTenant(testDatabase, { orgId: " " }, async () => 1)).rejects.toThrow(/company id/);
  });
});

describe("4. the role check", () => {
  it("finds nothing that can skip row-level security", async () => {
    expect(await roleCheck(testQuery)).toEqual([]);
  });
});

// Every read tool A can call, with arguments that read as much as possible, and B's names typed in.
const TOOL_CALLS: [string, Record<string, unknown>][] = [
  ["list_products", {}],
  ["list_products", { show: "low" }],
  ["list_products", { search: "saffron" }],
  ["list_products", { supplier: "zeta" }],
  ["get_product", { product: B_MARK.sku }],
  ["list_suppliers", {}],
  ["open_reorder_form", {}],
  ["list_purchase_orders", { status: "all" }],
  ["get_purchase_order", { po_no: "PO-1901" }],
  ["view_po_draft", {}],
  ["get_company_settings", {}],
  ["list_company_members", {}],
  ["get_my_plan", {}],
  [
    "show_inventory_dashboard",
    { title: "Everything", panels: [{ kind: "kpis" }, { kind: "chart", by: "supplier_value" }, { kind: "table", of: "low_stock" }, { kind: "table", of: "overdue_orders" }] },
  ],
  ["show_inventory_dashboard", { title: "More", panels: [{ kind: "table", of: "recent_changes" }, { kind: "table", of: "open_orders" }, { kind: "table", of: "slow_movers" }, { kind: "my_work" }] }],
];

const everything = (reply: McpReply) => JSON.stringify(reply);

describe.each(["stockroom_app", "owner"] as TestRole[])("5. every tool as company A (Worker connected as %s)", (role) => {
  // "owner" skips row-level security, so this run proves the code's own filters alone keep B out.
  beforeAll(() => setWorkerRole(role));
  afterAll(() => setWorkerRole("stockroom_app"));

  it.each(TOOL_CALLS)("%s %j shows nothing of company B", async (tool, args) => {
    const reply = await callTool(tool, args, aToken);
    const text = everything(reply);
    // Words A typed itself (like the order number it asked for) may be echoed back; nothing else of B may appear.
    const typed = JSON.stringify(args).toLowerCase();
    for (const secret of B_STRINGS.filter((s) => !typed.includes(s.toLowerCase()))) expect(text).not.toContain(secret);
  });

  it("A still sees its own rows (so the empty answers above are not an accident)", async () => {
    expect(everything(await callTool("list_products", { show: "low" }, aToken))).toContain(A_MARK.product);
    expect(everything(await callTool("list_suppliers", {}, aToken))).toContain(A_MARK.email);
    expect(everything(await callTool("open_reorder_form", {}, aToken))).toContain(A_MARK.sku);
    expect(everything(await callTool("get_purchase_order", { po_no: "PO-1900" }, aToken))).toContain(A_MARK.note);
    expect(everything(await callTool("list_purchase_orders", {}, aToken))).toContain("PO-1900");
    const dashboard = await callTool("show_inventory_dashboard", { title: "Low", panels: [{ kind: "table", of: "low_stock" }, { kind: "table", of: "overdue_orders" }] }, aToken);
    expect(everything(dashboard)).toContain(A_MARK.sku);
    expect(everything(dashboard)).toContain(A_MARK.supplier);
  });

  it("B's order and product get the very same 'not found' as ones that do not exist", async () => {
    const secretPo = textOf(await callTool("get_purchase_order", { po_no: "PO-1901" }, aToken));
    const missingPo = textOf(await callTool("get_purchase_order", { po_no: "PO-7777" }, aToken));
    expect(secretPo.replace("PO-1901", "#")).toBe(missingPo.replace("PO-7777", "#"));
    const secretSku = textOf(await callTool("get_product", { product: B_MARK.sku }, aToken));
    const missingSku = textOf(await callTool("get_product", { product: "MADE-UP" }, aToken));
    expect(secretSku.replace(B_MARK.sku, "#")).toBe(missingSku.replace("MADE-UP", "#"));
  });

  it("writes naming B's rows answer like made-up ones, and change nothing of B's", async () => {
    const order = (product: string) => callTool("create_purchase_orders", { items: [{ product, quantity: 1 }] }, aToken).then(textOf);
    expect((await order(B_MARK.sku)).replace(B_MARK.sku, "#")).toBe((await order("MADE-UP")).replace("MADE-UP", "#"));
    const stock = (product: string) => callTool("update_stock", { product, change: "sold", quantity: 1 }, aToken).then(textOf);
    expect((await stock(B_MARK.sku)).replace(B_MARK.sku, "#")).toBe((await stock("MADE-UP")).replace("MADE-UP", "#"));
    const deliver = (po_no: string) => callTool("confirm_delivery", { po_no }, aToken).then(textOf);
    expect((await deliver("PO-1901")).replace("PO-1901", "#")).toBe((await deliver("PO-7777")).replace("PO-7777", "#"));
    const [bOrder] = await testQuery("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [b.personalOrgId, B_MARK.po]);
    expect(bOrder?.status).toBe("sent");
    const [bMoves] = await testQuery("SELECT count(*)::int AS n FROM stock_movements WHERE org_id = $1 AND product_id = 90", [b.personalOrgId]);
    expect(bMoves?.n).toBe(2);
  });
});

describe("6. the markers are real", () => {
  it("B itself does see its marker rows, so the checks above would notice a leak", async () => {
    expect(everything(await callTool("list_products", { show: "low" }, bToken))).toContain(B_MARK.product);
    expect(everything(await callTool("list_suppliers", {}, bToken))).toContain(B_MARK.email);
    expect(everything(await callTool("get_purchase_order", { po_no: "PO-1901" }, bToken))).toContain(B_MARK.note);
    expect(everything(await callTool("get_product", { product: B_MARK.sku }, bToken))).toContain(B_MARK.note);
  });
});
