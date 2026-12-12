import { beforeAll, describe, expect, it } from "vitest";
import { nextMonth, previousPeriod } from "../src/dashboard";
import { callTool, connect, createUser, makeDedicated, textOf, type McpReply, type TestUser } from "./helpers";
import { testQueryIn } from "./setup";

// Step 19: show_dashboard. The model picks the panels; these tests check that each panel is
// filled with the CALLER's company data only, that the numbers agree with the other tools,
// and that the forecast is the simple average it says it is.

const structured = (reply: McpReply) => reply.result?.structuredContent as Record<string, any>; // any: the dashboard's own shape
const isRefused = (reply: McpReply) => reply.error !== undefined || reply.result?.isError === true;

const ALPHA_ONLY = { customer: "Alpha Private Buyers", email: "private@alpha.example" };
const ZETA_ONLY = { customer: "Zeta Hidden Traders", email: "hidden@zeta.example" };

let alice: TestUser; // shared tier
let aliceToken: string;
let bob: TestUser; // dedicated tier
let bobToken: string;

beforeAll(async () => {
  alice = await createUser("Dana");
  bob = await createUser("Eli");
  await makeDedicated(bob.personalOrgId);
  await testQueryIn("shared", "SELECT copy_demo_data($1)", [alice.personalOrgId]);
  await testQueryIn("enterprise", "SELECT copy_demo_data($1)", [bob.personalOrgId]);
  const insert = "INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 901, $2, $3, 'Secretville')";
  await testQueryIn("shared", insert, [alice.personalOrgId, ALPHA_ONLY.customer, ALPHA_ONLY.email]);
  await testQueryIn("enterprise", insert, [bob.personalOrgId, ZETA_ONLY.customer, ZETA_ONLY.email]);
  aliceToken = await connect(alice);
  bobToken = await connect(bob);
});

describe("date helpers", () => {
  it("whole months compare with the same number of whole months before", () => {
    expect(previousPeriod("2026-10-01", "2026-12-31")).toEqual({ from: "2026-07-01", to: "2026-09-30" });
    expect(previousPeriod("2026-11-01", "2026-11-30")).toEqual({ from: "2026-10-01", to: "2026-10-31" });
    expect(previousPeriod("2026-03-01", "2026-03-31")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(previousPeriod("2026-01-01", "2026-12-31")).toEqual({ from: "2025-01-01", to: "2025-12-31" });
  });
  it("any other period compares with the same number of days before", () => {
    expect(previousPeriod("2026-11-10", "2026-11-19")).toEqual({ from: "2026-10-31", to: "2026-11-09" });
  });
  it("the month after December is January of the next year", () => {
    expect(nextMonth("2026-12")).toBe("2027-01");
    expect(nextMonth("2026-09")).toBe("2026-10");
  });
});

describe("show_dashboard", () => {
  it("'how did we do last quarter': key numbers and a monthly chart, matching get_sales_summary", async () => {
    const period = { from: "2026-09-01", to: "2026-11-30" };
    const reply = await callTool("show_dashboard", { title: "Last quarter", panels: [{ kind: "kpis" }, { kind: "chart", by: "month" }], ...period }, aliceToken);
    expect(isRefused(reply)).toBe(false);
    const dash = structured(reply);
    expect(dash.title).toBe("Last quarter");
    expect(dash.panels.map((p: { kind: string }) => p.kind)).toEqual(["kpis", "bars"]);
    const summary = structured(await callTool("get_sales_summary", { group_by: "month", ...period }, aliceToken));
    expect(dash.panels[0].items[0]).toMatchObject({ label: "Revenue", value: summary.totals.revenue, money: true });
    expect(dash.panels[0].items[1].value).toBe(summary.totals.orders);
    expect(typeof dash.panels[0].items[0].change_pct).toBe("number");
    expect(dash.panels[1].bars.map((b: { label: string }) => b.label)).toEqual(["2026-09", "2026-10", "2026-11"]);
    expect(textOf(reply)).toContain('Dashboard "Last quarter"');
  });

  it("all time has no 'change from before', because there is no period before", async () => {
    const dash = structured(await callTool("show_dashboard", { title: "Overall", panels: [{ kind: "kpis" }] }, aliceToken));
    expect(dash.panels[0].items.every((i: { change_pct: unknown }) => i.change_pct === null)).toBe(true);
  });

  it("'what should we restock or drop': two tables with columns and money marked", async () => {
    const dash = structured(
      await callTool("show_dashboard", { title: "Restock", panels: [{ kind: "table", of: "top_products" }, { kind: "table", of: "slow_movers" }] }, aliceToken),
    );
    expect(dash.panels).toHaveLength(2);
    const top = dash.panels[0];
    expect(top.kind).toBe("table");
    expect(top.columns.find((c: { key: string }) => c.key === "revenue").money).toBe(true);
    expect(top.columns.find((c: { key: string }) => c.key === "units_sold").money).toBe(false);
    expect(top.rows.length).toBeGreaterThan(0);
  });

  it("the forecast's last bar is an estimate: the average of the 3 months before it", async () => {
    const dash = structured(await callTool("show_dashboard", { title: "Forecast", panels: [{ kind: "forecast" }], to: "2026-11-30" }, aliceToken));
    const bars = dash.panels[0].bars as { label: string; value: number; estimate: boolean }[];
    const estimate = bars.at(-1)!;
    expect(estimate).toMatchObject({ label: "2026-12", estimate: true });
    const last3 = bars.slice(-4, -1);
    expect(last3.every((b) => !b.estimate)).toBe(true);
    expect(estimate.value).toBeCloseTo(last3.reduce((s, b) => s + b.value, 0) / 3, 2);
    expect(dash.panels[0].note).toContain("ESTIMATE");
  });

  it("'what am I working on': my own draft, imports and reports", async () => {
    await callTool("add_to_draft", { customer: "Karachi Foods", items: [{ product: "Basmati Rice 5kg", quantity: 3 }] }, aliceToken);
    const dash = structured(await callTool("show_dashboard", { title: "My work", panels: [{ kind: "my_work" }] }, aliceToken));
    const items = dash.panels[0].items as { label: string; value: string }[];
    expect(items.map((i) => i.label)).toEqual(["Draft order", "Newest import", "Newest report"]);
    expect(items[0]!.value).toContain("Karachi Foods");
    expect(items[0]!.value).toContain("3 unit(s)");
    // Bob has no draft: Alice's draft is hers alone.
    const bobs = structured(await callTool("show_dashboard", { title: "My work", panels: [{ kind: "my_work" }] }, bobToken));
    expect(bobs.panels[0].items[0].value).toBe("No draft.");
  });

  it("targets with no playbook says how to add them, without inventing any", async () => {
    const dash = structured(await callTool("show_dashboard", { title: "Targets", panels: [{ kind: "targets" }] }, bobToken));
    expect(dash.panels[0].items).toEqual([]);
    expect(dash.panels[0].note).toContain("no sales targets");
  });

  it("refuses more than 4 panels, an unknown panel, and dates the wrong way round", async () => {
    const five = Array.from({ length: 5 }, () => ({ kind: "kpis" }));
    expect(isRefused(await callTool("show_dashboard", { title: "Too many", panels: five }, aliceToken))).toBe(true);
    expect(isRefused(await callTool("show_dashboard", { title: "Bad", panels: [{ kind: "html", code: "<script>" }] }, aliceToken))).toBe(true);
    expect(isRefused(await callTool("show_dashboard", { title: "Bad", panels: [{ kind: "table", of: "users" }] }, aliceToken))).toBe(true);
    expect(isRefused(await callTool("show_dashboard", { title: "Backwards", panels: [{ kind: "kpis" }], from: "2026-12-01", to: "2026-01-01" }, aliceToken))).toBe(true);
  });
});

describe("Tenant isolation: every panel shows the caller's company only", () => {
  it("each company's own new order shows on its own dashboard, never on the other's", async () => {
    const a = await callTool("create_order", { customer: ALPHA_ONLY.customer, items: [{ product: "Basmati Rice 5kg", quantity: 7 }] }, aliceToken);
    const b = await callTool("create_order", { customer: ZETA_ONLY.customer, items: [{ product: "Basmati Rice 5kg", quantity: 9 }] }, bobToken);
    expect(isRefused(a) || isRefused(b)).toBe(false);
    const panels = [{ kind: "table", of: "recent_orders" }, { kind: "chart", by: "customer" }, { kind: "table", of: "best_customers" }, { kind: "chart", by: "city" }];
    const aliceText = JSON.stringify(await callTool("show_dashboard", { title: "Everything", panels }, aliceToken));
    const bobText = JSON.stringify(await callTool("show_dashboard", { title: "Everything", panels }, bobToken));
    expect(aliceText).toContain(ALPHA_ONLY.customer);
    expect(aliceText).not.toContain(ZETA_ONLY.customer);
    expect(aliceText).not.toContain("Zetaville");
    expect(bobText).toContain(ZETA_ONLY.customer);
    expect(bobText).not.toContain(ALPHA_ONLY.customer);
  });

  it("a company id slipped into the arguments is refused or ignored", async () => {
    const reply = await callTool("show_dashboard", { title: "Sneaky", panels: [{ kind: "table", of: "recent_orders" }], org_id: bob.personalOrgId }, aliceToken);
    expect(JSON.stringify(reply)).not.toContain(ZETA_ONLY.customer);
  });

  it("the key numbers of the two companies are counted separately", async () => {
    const mine = structured(await callTool("show_dashboard", { title: "Mine", panels: [{ kind: "kpis" }] }, aliceToken));
    const [alpha] = await testQueryIn("shared", "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [alice.personalOrgId]);
    expect(mine.panels[0].items[1].value).toBe(alpha?.n);
  });
});
