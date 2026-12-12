import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { vectorText } from "../src/embedding";
import { forTenant } from "../src/tenant";
import { testEmbedder, testEmbedding } from "../src/test-embedder";
import { roleCheck, TENANT_TABLES } from "../scripts/role-check";
import { callTool, newSignedInUser, textOf, type McpReply, type TestUser } from "./helpers";
import { setWorkerRole, testDatabase, testQuery, type TestRole } from "./setup";

// The data matrix (book lesson 19.12): act as one company against EVERY table
// and EVERY tool, and find nothing of another company's.
//
// Two companies, A and B. Both get the sample sales, and each also gets a few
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

const A_MARK = { customer: "Alpha Own Traders", email: "own@alpha.example", product: "Alpha Own Cardamom 50g", order: "SO-8001", importId: "0b8f3c1e-7a51-4d1c-9a57-000000000001", reportId: "0b8f3c1e-7a51-4d1c-9a57-000000000011" };
const B_MARK = { customer: "Zeta Secret Traders", email: "secret@zeta.example", product: "Zeta Secret Saffron 1g", order: "SO-9001", importId: "0b8f3c1e-7a51-4d1c-9a57-000000000002", reportId: "0b8f3c1e-7a51-4d1c-9a57-000000000012" };
const B_STRINGS = [B_MARK.customer, B_MARK.email, B_MARK.product, B_MARK.order, "Zeta", "zeta"];

/** Adds a company's marker rows to every table, as the owner (who skips RLS). */
async function addMarkers(orgId: string, userId: string, m: typeof A_MARK): Promise<void> {
  await testQuery("INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 900, $2, $3, 'Markertown')", [orgId, m.customer, m.email]);
  await testQuery("INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES ($1, 900, 1, $2, 99.50)", [orgId, m.product]);
  // The newest order of the company, so it is on every first page.
  await testQuery("INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 900, $2, 900, '2026-11-30')", [orgId, m.order]);
  await testQuery("INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 900, 1, 900, 3, 99.50)", [orgId]);
  await testQuery(
    `INSERT INTO staging.flat_sales VALUES ($1, 9000, $2, '2026-11-30', $3, $4, 'Markertown', $5, 'Spices', '99.50', '99.50', '3')`,
    [orgId, m.order, m.customer, m.email, m.product],
  );
  await testQuery(
    `INSERT INTO staging.sales_1nf VALUES ($1, $2, 1, '2026-11-30', $3, $4, 'Markertown', $5, 'Spices', 99.50, 99.50, 3)`,
    [orgId, m.order, m.customer, m.email, m.product],
  );
  await testQuery(`INSERT INTO staging.orders_2nf VALUES ($1, $2, '2026-11-30', $3, $4, 'Markertown')`, [orgId, m.order, m.customer, m.email]);
  await testQuery(`INSERT INTO staging.order_lines_2nf VALUES ($1, $2, 1, $3, 'Spices', 99.50, 99.50, 3)`, [orgId, m.order, m.product]);
  // Step 7: each company's settings row.
  await testQuery("INSERT INTO company_settings (org_id, currency, sales_threshold) VALUES ($1, 'EUR', 900)", [orgId]);
  // Step 10: each company's playbook.
  await testQuery("INSERT INTO company_playbooks (org_id, sales_targets) VALUES ($1, jsonb_build_array($2::text))", [orgId, `${m.customer} target`]);
  // Step 12: an import with one failed row.
  await testQuery("INSERT INTO imports (org_id, import_id, user_id, file_hash, rows_total, status) VALUES ($1, $2::uuid, $3, 'x', 1, 'finished')", [orgId, m.importId, userId]);
  await testQuery("INSERT INTO import_rows (org_id, import_id, row_no, problem) VALUES ($1, $2::uuid, 2, $3)", [orgId, m.importId, `No customer called ${m.customer}`]);
  // Step 13: a published report.
  const report = { from: "2026-01", to: "2026-12", orders: 1, revenue: 1, average_order_value: 1, months: [], top_products: [], top_customers: [{ name: m.customer, revenue: 1, orders: 1 }] };
  await testQuery(
    "INSERT INTO reports (org_id, report_id, user_id, first_month, last_month, status, report, approved_by, published_at) VALUES ($1, $2::uuid, $3, '2026-01-01', '2026-12-01', 'published', $4::text::jsonb, $3, now())",
    [orgId, m.reportId, userId, JSON.stringify(report)],
  );
  // Step 15: an order.created event that names the company's customer and order.
  await testQuery(
    "INSERT INTO events (org_id, name, fact, user_id, data) VALUES ($1, 'order.created', $2, $3, $4::text::jsonb)",
    [orgId, `order:${m.order}`, userId, JSON.stringify({ order_no: m.order, order_date: "2026-11-30", customer: m.customer, total: 298.5, currency: "EUR", lines: 1 })],
  );
  // Step 8: a policy rule and a product description, both with embeddings.
  const embedding = (text: string) => vectorText(testEmbedding(text));
  const rule = `${m.customer} get a saffron discount of 77%.`;
  await testQuery("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'markers', $2)", [orgId, `${m.customer} rules`]);
  await testQuery(
    "INSERT INTO policy_passages (org_id, document_id, line, content, embedding_model, embedding) VALUES ($1, 'markers', 3, $2, $3, $4::vector)",
    [orgId, rule, testEmbedder.model, embedding(rule)],
  );
  // Step 20: a Checkout and a Stripe event, recorded against this company.
  await testQuery("INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by) VALUES ($1, $2, 'team', $3)", [orgId, `cs_test_${m.order}`, userId]);
  await testQuery("INSERT INTO stripe_events (org_id, event_id, type, created_at, outcome) VALUES ($1, $2, 'checkout.session.completed', now(), 'applied')", [orgId, `evt_${m.order}`]);
  await testQuery(
    "UPDATE products SET description = $2, description_embedding = $3::vector, description_embedding_model = $4 WHERE org_id = $1 AND product_id = 900",
    [orgId, m.product, embedding(m.product), testEmbedder.model],
  );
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
      q("SELECT count(*)::int AS n FROM customers WHERE org_id = $1 OR email = $2", [b.personalOrgId, B_MARK.email]),
    );
    expect(row?.n).toBe(0);
  });
});

describe("2. writes that must be refused or change nothing", () => {
  const refused = (work: (q: (sql: string, params: unknown[]) => Promise<unknown>) => Promise<unknown>) =>
    expect(asConnector(a.personalOrgId, work)).rejects.toThrow();

  it("A cannot insert a row for B (WITH CHECK) in any business table", async () => {
    const B = b.personalOrgId;
    await refused((q) => q("INSERT INTO categories (org_id, name) VALUES ($1, 'Planted')", [B]));
    await refused((q) => q("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'x', 'x@x.example', 'x')", [B]));
    await refused((q) => q("INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, 1, 'x', 1)", [B]));
    await refused((q) => q("INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'SO-X', 1, '2026-12-01')", [B]));
    await refused((q) => q("INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 1, 99, 1, 1, 1)", [B]));
    await refused((q) => q("INSERT INTO company_playbooks (org_id) VALUES ($1 || 'x')", [B]));
    await refused((q) => q("INSERT INTO imports (org_id, import_id, user_id, file_hash, rows_total) VALUES ($1, gen_random_uuid(), 'x', 'x', 1)", [B]));
    await refused((q) => q("INSERT INTO import_rows (org_id, import_id, row_no, problem) VALUES ($1, $2::uuid, 3, 'x')", [B, B_MARK.importId]));
    await refused((q) => q("INSERT INTO reports (org_id, report_id, user_id, year) VALUES ($1, gen_random_uuid(), 'x', 2026)", [B]));
    await refused((q) => q("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'planted', 'Planted')", [B]));
    await refused((q) =>
      q("INSERT INTO policy_passages (org_id, document_id, line, content, embedding_model, embedding) VALUES ($1, 'markers', 9, 'x', 'x', $2::vector)", [B, vectorText(testEmbedding("x"))]),
    );
    await expect(
      asConnector(a.personalOrgId, (q) => q("INSERT INTO categories (org_id, name) VALUES ($1, 'Planted')", [B])),
    ).rejects.toThrow(/row-level security/);
  });

  it("A cannot move one of its own rows over to B (WITH CHECK on UPDATE)", async () => {
    await expect(
      asConnector(a.personalOrgId, (q) => q("UPDATE customers SET org_id = $1 WHERE org_id = $2 AND customer_id = 900", [b.personalOrgId, a.personalOrgId])),
    ).rejects.toThrow(/row-level security/);
  });

  it("A's updates and deletes of B's rows change nothing", async () => {
    const changed = await asConnector(a.personalOrgId, async (q) => [
      ...(await q("UPDATE customers SET city = 'Hacked' WHERE org_id = $1 RETURNING 1", [b.personalOrgId])),
      ...(await q("DELETE FROM order_items WHERE org_id = $1 RETURNING 1", [b.personalOrgId])),
      ...(await q("DELETE FROM orders WHERE order_no = $1 RETURNING 1", [B_MARK.order])),
    ]);
    expect(changed).toEqual([]);
    const [still] = await testQuery("SELECT city FROM customers WHERE org_id = $1 AND email = $2", [b.personalOrgId, B_MARK.email]);
    expect(still?.city).toBe("Markertown");
  });

  it("A's order cannot point at B's customer (the company is part of the foreign key)", async () => {
    // Customer 901 exists only in company B. (Added first: the test Postgres has
    // one connection, so it cannot be used while the transaction below holds it.)
    await testQuery("INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 901, 'Only B', 'only@b.example', 'x') ON CONFLICT DO NOTHING", [b.personalOrgId]);
    await expect(
      asConnector(a.personalOrgId, (q) =>
        q("INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'SO-FK', 901, '2026-12-01')", [a.personalOrgId]),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it("the connector cannot write to staging, TRUNCATE, change the schema or run the owner's function", async () => {
    await refused((q) => q("INSERT INTO staging.orders_2nf VALUES ($1, 'SO-S', '2026-12-01', 'x', 'x@x', 'x')", [a.personalOrgId]));
    await refused((q) => q("TRUNCATE orders CASCADE", []));
    await refused((q) => q("CREATE TABLE public.sneaky (x int)", []));
    await refused((q) => q("ALTER TABLE orders DISABLE ROW LEVEL SECURITY", []));
    await refused((q) => q("SELECT copy_demo_data('stolen')", []));
    await refused((q) => q("SELECT count(*) FROM schema_migrations", []));
  });
});

describe("3. one shared connection, many transactions", () => {
  it("never carries a company over to the next transaction", async () => {
    // PGlite is one connection, like one pooled Hyperdrive connection lent out again and again.
    for (let i = 0; i < 40; i++) {
      const orgId = i % 2 === 0 ? a.personalOrgId : b.personalOrgId;
      const rows = await asConnector(orgId, (q) => q("SELECT DISTINCT org_id FROM orders", []));
      expect(rows.map((r) => r.org_id)).toEqual([orgId]);
    }
    const [after] = await asConnector(null, (q) => q("SELECT count(*)::int AS n FROM orders", []));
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

// Every tool A can call, with arguments that read as much as possible.
const TOOL_CALLS: [string, Record<string, unknown>][] = [
  ["describe_schema", { include_staging: true }],
  ...["monthly_revenue", "top_products", "best_customers", "revenue_by_category", "revenue_by_city", "average_order_value", "repeat_customers", "slow_movers", "sold_vs_list_price", "recent_orders"].map(
    (question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 50 }],
  ),
  ...["customer_cities", "customer_names", "product_prices", "revenue_by_city"].map((comparison): [string, Record<string, unknown>] => ["compare_designs", { comparison }]),
  ["list_orders", { limit: 50 }],
  ["list_orders", { customer: "zeta", limit: 50 }],
  ["list_orders", { product: "saffron", limit: 50 }],
  ["get_order", { order_no: B_MARK.order }],
  ...["month", "product", "customer"].map((group_by): [string, Record<string, unknown>] => ["get_sales_summary", { group_by, limit: 50 }]),
  ["list_company_members", {}],
  ["open_order_form", { customer: "zeta", items: [{ product: "saffron" }] }],
  ["search_sales_policy", { question: "saffron discount for traders" }],
  ["get_company_playbook", {}],
  ["get_import_status", {}],
  ["get_import_status", { import_id: B_MARK.importId }],
  ["cancel_report", { report_id: B_MARK.reportId }],
  ["get_report_status", {}],
  ["list_recent_events", {}],
  ["get_report_status", { report_id: B_MARK.reportId }],
  ["find_products", { looking_for: "hidden saffron", limit: 10 }],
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
    const page = await callTool("list_orders", { limit: 5 }, aToken);
    expect(everything(page)).toContain(A_MARK.order);
    const summary = await callTool("get_sales_summary", { group_by: "product", limit: 50 }, aToken);
    expect(everything(summary)).toContain(A_MARK.product);
    const form = await callTool("open_order_form", {}, aToken);
    expect(everything(form)).toContain(A_MARK.email);
    expect(everything(form)).toContain(A_MARK.product);
    const policy = await callTool("search_sales_policy", { question: "saffron discount for traders" }, aToken);
    expect(everything(policy)).toContain(A_MARK.customer);
    expect(everything(await callTool("get_company_playbook", {}, aToken))).toContain(A_MARK.customer);
    expect(everything(await callTool("get_import_status", {}, aToken))).toContain(A_MARK.customer);
    expect(everything(await callTool("get_report_status", {}, aToken))).toContain(A_MARK.customer);
    expect(everything(await callTool("list_recent_events", {}, aToken))).toContain(A_MARK.customer);
    const products = await callTool("find_products", { looking_for: "alpha cardamom" }, aToken);
    expect(everything(products)).toContain(A_MARK.product);
  });

  it("B's order gets the very same 'not found' as an order that does not exist", async () => {
    const secret = textOf(await callTool("get_order", { order_no: B_MARK.order }, aToken));
    const missing = textOf(await callTool("get_order", { order_no: "SO-7777" }, aToken));
    expect(secret.replace(B_MARK.order, "#")).toBe(missing.replace("SO-7777", "#"));
  });

  it("create_order answers the same for B's customer and product as for made-up ones, and saves nothing", async () => {
    const make = (customer: string, product: string) =>
      callTool("create_order", { customer, items: [{ product, quantity: 1 }] }, aToken).then(textOf);
    expect((await make(B_MARK.customer, "Basmati Rice 5kg")).replace(B_MARK.customer, "#")).toBe(
      (await make("Made Up Traders", "Basmati Rice 5kg")).replace("Made Up Traders", "#"),
    );
    expect((await make("Karachi Foods", B_MARK.product)).replace(B_MARK.product, "#")).toBe(
      (await make("Karachi Foods", "Made Up Spice")).replace("Made Up Spice", "#"),
    );
    const [bOrders] = await testQuery("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date > '2026-11-30'", [b.personalOrgId]);
    expect(bOrders?.n).toBe(0);
  });
});

describe("6. the markers are real", () => {
  it("B itself does see its marker rows, so the checks above would notice a leak", async () => {
    const page = await callTool("list_orders", { limit: 5 }, bToken);
    expect(everything(page)).toContain(B_MARK.order);
    const form = await callTool("open_order_form", {}, bToken);
    expect(everything(form)).toContain(B_MARK.email);
    const order = await callTool("get_order", { order_no: B_MARK.order }, bToken);
    expect(everything(order)).toContain(B_MARK.product);
    const policy = await callTool("search_sales_policy", { question: "saffron discount for traders" }, bToken);
    expect(everything(policy)).toContain(B_MARK.customer);
    expect(everything(await callTool("get_import_status", { import_id: B_MARK.importId }, bToken))).toContain(B_MARK.customer);
    expect(everything(await callTool("get_report_status", { report_id: B_MARK.reportId }, bToken))).toContain(B_MARK.customer);
    const products = await callTool("find_products", { looking_for: "hidden saffron", limit: 10 }, bToken);
    expect(everything(products)).toContain(B_MARK.product);
  });
});
