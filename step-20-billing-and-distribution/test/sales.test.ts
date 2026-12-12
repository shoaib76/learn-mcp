import { beforeAll, describe, expect, it } from "vitest";
import { addMember, callTool, connect, createUser, mcpRequest, newSignedInUser, textOf, type McpReply, type TestUser } from "./helpers";
import { testQuery } from "./setup";

// The tests carried over from step 5: the Neon sales database (its migrations from
// a flat spreadsheet to 3NF) and the three read-only tools on top of it.
// They run against PGlite, a real Postgres, with the same migrations as Neon.

const QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "slow_movers",
  "sold_vs_list_price",
  "recent_orders",
];

/** Gives a company the sample sales, as `npm run db:seed` does. */
async function seed(orgId: string): Promise<number> {
  const [row] = await testQuery("SELECT copy_demo_data($1) AS orders", [orgId]);
  return Number(row?.orders);
}

const rowsOf = (reply: McpReply) => (reply.result?.structuredContent?.rows ?? []) as Record<string, unknown>[];
const failed = (reply: McpReply) => reply.error !== undefined || reply.result?.isError === true;

describe("the migrations: from a flat spreadsheet to third normal form", () => {
  it("loads the flat spreadsheet with its mistakes: one customer with two cities", async () => {
    const rows = await testQuery(
      "SELECT DISTINCT customer_city FROM staging.flat_sales WHERE org_id = 'demo' AND customer_email = $1 ORDER BY 1",
      ["orders@karachifoods.example"],
    );
    expect(rows.map((r) => r.customer_city)).toEqual(["Karachi", "Lahore"]);
  });

  it("1NF: cuts cells with several products into one row per product, losing nothing", async () => {
    const [many] = await testQuery("SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = 'demo' AND product_name LIKE '%,%'", []);
    expect(many?.n).toBe(3);
    const [left] = await testQuery("SELECT count(*)::int AS n FROM staging.sales_1nf WHERE product_name LIKE '%,%'", []);
    expect(left?.n).toBe(0);
    // Every unit sold in the spreadsheet is still there after the split.
    const [flat] = await testQuery(
      "SELECT sum(q::int)::int AS units FROM staging.flat_sales, unnest(string_to_array(quantity, ',')) AS q WHERE org_id = 'demo'",
      [],
    );
    const [oneNf] = await testQuery("SELECT sum(quantity)::int AS units FROM staging.sales_1nf WHERE org_id = 'demo'", []);
    expect(oneNf?.units).toBe(flat?.units);
  });

  it("3NF: stores each customer, product and category once", async () => {
    const counts = await testQuery(
      `SELECT (SELECT count(*) FROM customers WHERE org_id = 'demo')::int AS customers,
              (SELECT count(*) FROM categories WHERE org_id = 'demo')::int AS categories,
              (SELECT count(*) FROM products WHERE org_id = 'demo')::int AS products,
              (SELECT count(*) FROM orders WHERE org_id = 'demo')::int AS orders`,
      [],
    );
    expect(counts[0]).toEqual({ customers: 13, categories: 5, products: 16, orders: 244 });
    const [karachi] = await testQuery("SELECT name, city FROM customers WHERE org_id = 'demo' AND email = $1", ["orders@karachifoods.example"]);
    expect(karachi).toEqual({ name: "Karachi Foods", city: "Karachi" });
    const [indus] = await testQuery("SELECT name FROM customers WHERE org_id = 'demo' AND email = $1", ["buying@industraders.example"]);
    expect(indus?.name).toBe("Indus Traders");
  });

  it("3NF: the total revenue is the same as in the 1NF table", async () => {
    const [oneNf] = await testQuery("SELECT sum(quantity * unit_price)::float8 AS total FROM staging.sales_1nf WHERE org_id = 'demo'", []);
    const [threeNf] = await testQuery("SELECT sum(quantity * unit_price)::float8 AS total FROM order_items WHERE org_id = 'demo'", []);
    expect(threeNf?.total).toBeCloseTo(Number(oneNf?.total), 2);
  });

  it("keeps the price paid on each line (the copy on purpose), even after the list price went up", async () => {
    const [basmati] = await testQuery(
      `SELECT p.list_price::float8 AS list_price, min(i.unit_price)::float8 AS lowest_paid
         FROM products p JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
        WHERE p.org_id = 'demo' AND p.name = 'Basmati Rice 5kg' GROUP BY p.list_price`,
      [],
    );
    expect(basmati?.list_price).toBe(13.75);
    expect(Number(basmati?.lowest_paid)).toBeLessThan(13.75);
  });

  it("refuses bad rows: a zero quantity, and a line pointing at another company's product", async () => {
    const orgId = `test-org-${crypto.randomUUID()}`;
    await seed(orgId);
    await expect(
      testQuery("INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 1, 99, 1, 0, 1)", [orgId]),
    ).rejects.toThrow(/check constraint/);
    // Product 1 exists for the demo company and for orgId, but not for this made-up company:
    // the foreign key includes org_id, so a row can never point across companies.
    await expect(
      testQuery("INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ('other-company', 1, 1, 1, 1, 1)", []),
    ).rejects.toThrow(/foreign key/);
  });

  it("copy_demo_data copies once, and refuses the demo company itself", async () => {
    const orgId = `test-org-${crypto.randomUUID()}`;
    expect(await seed(orgId)).toBe(244);
    expect(await seed(orgId)).toBe(0);
    await expect(seed("demo")).rejects.toThrow(/real company id/);
  });
});

describe("the read-only tools", () => {
  let user: TestUser;
  let token: string;

  beforeAll(async () => {
    ({ user, token } = await newSignedInUser("Ayesha"));
    await seed(user.personalOrgId);
  });

  it("lists thirty-four tools, only the fifteen that change things write, and none takes SQL or a company", async () => {
    const reply = await mcpRequest("tools/list", {}, { token });
    const tools = reply.result?.tools as { name: string; annotations: { readOnlyHint: boolean }; inputSchema: { properties?: Record<string, unknown> } }[];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "cancel_report",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_playbook",
      "get_company_settings",
      "get_import_status",
      "get_my_plan",
      "get_order",
      "get_report_status",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "show_dashboard",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "upgrade_plan",
      "view_draft",
    ]);
    const writers = ["generate_sales_report", "cancel_report", "start_sales_report", "approve_report", "bulk_import_orders", "add_to_draft", "clear_draft", "submit_draft", "add_policy_document", "create_order", "update_company_playbook", "update_company_settings", "invite_member", "remove_member", "upgrade_plan"];
    for (const tool of tools) {
      expect(tool.annotations.readOnlyHint).toBe(!writers.includes(tool.name));
      const inputs = Object.keys(tool.inputSchema.properties ?? {});
      expect(inputs.some((name) => /sql|query|org|company|user/i.test(name))).toBe(false);
    }
  });

  it("describe_schema shows the thirteen tables with their keys and this company's row counts", async () => {
    const reply = await callTool("describe_schema", {}, token);
    const tables = reply.result?.structuredContent?.tables as { table: string; constraints: string[]; rowsForYourCompany?: number }[];
    expect(tables.map((t) => t.table)).toEqual(["categories", "customers", "products", "orders", "order_items", "company_settings", "policy_documents", "policy_passages", "company_playbooks", "imports", "import_rows", "reports", "events"]);
    const orders = tables.find((t) => t.table === "orders");
    expect(orders?.rowsForYourCompany).toBe(244);
    expect(orders?.constraints).toContain("PRIMARY KEY (org_id, order_id)");
    expect(orders?.constraints.some((c) => c.startsWith("FOREIGN KEY (org_id, customer_id) REFERENCES customers"))).toBe(true);
    expect(textOf(reply)).toContain("## order_items (");
  });

  it("describe_schema can also show the staging tables", async () => {
    const reply = await callTool("describe_schema", { include_staging: true }, token);
    const names = (reply.result?.structuredContent?.tables as { schema: string; table: string }[]).map((t) => `${t.schema}.${t.table}`);
    expect(names).toEqual(expect.arrayContaining(["staging.flat_sales", "staging.sales_1nf", "staging.orders_2nf", "staging.order_lines_2nf"]));
  });

  it.each(QUESTIONS)("answers %s with rows", async (question) => {
    const reply = await callTool("answer_business_question", { question }, token);
    expect(reply.result?.isError).toBeUndefined();
    expect(rowsOf(reply).length).toBeGreaterThan(0);
  });

  it("names Karachi Foods as the best customer", async () => {
    const reply = await callTool("answer_business_question", { question: "best_customers", limit: 3 }, token);
    expect(rowsOf(reply)).toHaveLength(3);
    expect(rowsOf(reply)[0]?.customer).toBe("Karachi Foods");
    expect(textOf(reply)).toContain("| customer | city | orders | revenue |");
  });

  it("limits answers to the dates asked for", async () => {
    const reply = await callTool("answer_business_question", { question: "monthly_revenue", from: "2026-11-01", to: "2026-11-30" }, token);
    expect(rowsOf(reply).map((r) => r.month)).toEqual(["2026-11"]);
  });

  it("explains a from date after the to date instead of failing", async () => {
    const reply = await callTool("answer_business_question", { question: "top_products", from: "2026-12-01", to: "2026-01-01" }, token);
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("Swap them");
  });

  it("refuses a question that is not on the list", async () => {
    const reply = await callTool("answer_business_question", { question: "DROP TABLE orders" }, token);
    expect(failed(reply)).toBe(true);
  });

  it("compare_designs finds the customer with two cities", async () => {
    const reply = await callTool("compare_designs", { comparison: "customer_cities" }, token);
    const anomalies = reply.result?.structuredContent?.anomalies as string[];
    expect(anomalies).toHaveLength(1);
    expect(anomalies[0]).toContain("orders@karachifoods.example");
    expect(anomalies[0]).toContain("Lahore");
  });

  it("compare_designs shows the flat totals miss the cells with several products", async () => {
    const reply = await callTool("compare_designs", { comparison: "revenue_by_city" }, token);
    const anomalies = reply.result?.structuredContent?.anomalies as string[];
    expect(anomalies[0]).toContain("3 flat row(s) hold several products in one cell");
    expect(anomalies.some((a) => a.startsWith("Lahore:"))).toBe(true);
  });

  it("compare_designs explains a price change is not a mistake", async () => {
    const reply = await callTool("compare_designs", { comparison: "product_prices" }, token);
    expect(textOf(reply)).toContain("Basmati Rice 5kg has 2 list prices");
    expect(textOf(reply)).toContain("copy we keep on purpose");
  });
});

describe("tenant isolation: a company sees only its own sales", () => {
  let owner: TestUser;
  let ownerToken: string;
  let outsiderToken: string;

  beforeAll(async () => {
    ({ user: owner, token: ownerToken } = await newSignedInUser("Bilal"));
    await seed(owner.personalOrgId);
    // A second company that has no sales of its own.
    outsiderToken = (await newSignedInUser("Sana")).token;
  });

  it("gives a company without data empty answers, not another company's rows", async () => {
    const reply = await callTool("answer_business_question", { question: "best_customers" }, outsiderToken);
    expect(rowsOf(reply)).toEqual([]);
    expect(textOf(reply)).toContain("No sales found for your company");
    expect(textOf(reply)).not.toContain("Karachi Foods");
  });

  it("counts zero rows for that company in describe_schema", async () => {
    const reply = await callTool("describe_schema", {}, outsiderToken);
    const tables = reply.result?.structuredContent?.tables as { rowsForYourCompany?: number }[];
    expect(tables.every((t) => t.rowsForYourCompany === 0)).toBe(true);
  });

  it("has nothing to compare for that company", async () => {
    const reply = await callTool("compare_designs", { comparison: "customer_cities" }, outsiderToken);
    expect(reply.result?.isError).toBe(true);
    expect(textOf(reply)).not.toContain("karachifoods");
  });

  it("ignores a company id slipped into the arguments", async () => {
    const reply = await callTool("answer_business_question", { question: "best_customers", orgId: owner.personalOrgId, org_id: "demo" }, outsiderToken);
    expect(rowsOf(reply)).toEqual([]);
  });

  it("shows a member the data of the company they connected to, and only that one", async () => {
    const member = await createUser("Kamran");
    await addMember(owner.personalOrgId, member.userId, "member");
    const inOwnersCompany = await connect(member, owner.personalOrgId);
    const inOwnCompany = await connect(member, member.personalOrgId);
    const there = await callTool("answer_business_question", { question: "average_order_value" }, inOwnersCompany);
    const here = await callTool("answer_business_question", { question: "average_order_value" }, inOwnCompany);
    expect(rowsOf(there)[0]?.orders).toBe(244);
    expect(rowsOf(here)[0]?.orders).toBe(0);
    // The owner, connected to the same company, sees the same total.
    const mine = await callTool("answer_business_question", { question: "average_order_value" }, ownerToken);
    expect(rowsOf(mine)[0]).toEqual(rowsOf(there)[0]);
  });
});
