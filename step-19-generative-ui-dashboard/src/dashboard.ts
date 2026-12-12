/**
 * Step 19: the intent-driven dashboard. The model reads what the user asked, picks up to
 * four PANELS from a fixed list (an "approved parts" screen, book lesson 20.10), and
 * show_dashboard fills them with this company's live data.
 *
 * Why approved parts, and not a screen the model writes itself: every panel here runs
 * reviewed SQL for the caller's company only, and the widget draws it with fixed, tested
 * code. The model chooses WHAT to show; it never writes the page or the query.
 *
 * Every panel comes out in one of four shapes, which are the widget library's parts:
 *   kpis    big numbers (KPI cards)
 *   bars    a bar chart
 *   table   rows and columns
 *   list    short lines of text (work in progress, targets)
 */
import { z } from "zod";
import type { Query, Row } from "./db";
import { answerQuestion, type QuestionName } from "./questions";

// ---------------------------------------------------------------------------
// What the model may ask for
// ---------------------------------------------------------------------------

export const CHART_BY = ["month", "product", "customer", "category", "city"] as const;
export const TABLE_OF = ["top_products", "best_customers", "repeat_customers", "slow_movers", "recent_orders", "sold_vs_list_price"] as const;

export const panelRequest = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("kpis").describe("Revenue, orders and average order, with the change from the period before when from and to are given.") }),
  z.object({ kind: z.literal("chart"), by: z.enum(CHART_BY).describe("Revenue per month, product, customer, category or city.") }),
  z.object({ kind: z.literal("table"), of: z.enum(TABLE_OF).describe("Which list to show as a table.") }),
  z.object({ kind: z.literal("forecast").describe("The last 6 months and an ESTIMATE for the next month (the average of the last 3).") }),
  z.object({ kind: z.literal("my_work").describe("The user's own work in progress: their draft order, newest import and newest report.") }),
  z.object({ kind: z.literal("targets").describe("The company's sales targets and sign-off steps, from its playbook.") }),
]);
export type PanelRequest = z.infer<typeof panelRequest>;

// ---------------------------------------------------------------------------
// What the widget draws (the parts of the library)
// ---------------------------------------------------------------------------

const cell = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const panelShape = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("kpis"),
    title: z.string(),
    items: z.array(z.object({ label: z.string(), value: z.number(), money: z.boolean(), change_pct: z.number().nullable() })),
    note: z.string().optional(),
  }),
  z.object({
    kind: z.literal("bars"),
    title: z.string(),
    bars: z.array(z.object({ label: z.string(), value: z.number(), estimate: z.boolean() })),
    note: z.string().optional(),
  }),
  z.object({
    kind: z.literal("table"),
    title: z.string(),
    columns: z.array(z.object({ key: z.string(), label: z.string(), money: z.boolean() })),
    rows: z.array(z.record(z.string(), cell)),
    note: z.string().optional(),
  }),
  z.object({
    kind: z.literal("list"),
    title: z.string(),
    items: z.array(z.object({ label: z.string(), value: z.string() })),
    note: z.string().optional(),
  }),
]);
export type Panel = z.infer<typeof panelShape>;

export const dashboardShape = z.object({
  title: z.string(),
  from: z.string().nullable(),
  to: z.string().nullable(),
  panels: z.array(panelShape),
});
export type Dashboard = z.infer<typeof dashboardShape>;

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
const day = (text: string): number => Date.parse(`${text}T00:00:00Z`);
const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The period just before from..to, for "compared with before". Whole calendar months (a month,
 * a quarter, a year) compare with the same number of whole months before; any other period
 * with the same number of days before.
 */
export function previousPeriod(from: string, to: string): { from: string; to: string } {
  const start = new Date(day(from));
  const afterEnd = new Date(day(to) + DAY_MS);
  if (start.getUTCDate() === 1 && afterEnd.getUTCDate() === 1) {
    const months = (afterEnd.getUTCFullYear() - start.getUTCFullYear()) * 12 + (afterEnd.getUTCMonth() - start.getUTCMonth());
    const begin = Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - months, 1);
    return { from: iso(begin), to: iso(day(from) - DAY_MS) };
  }
  const length = day(to) - day(from) + DAY_MS;
  return { from: iso(day(from) - length), to: iso(day(from) - DAY_MS) };
}

/** "2026-11" -> "2026-12". */
export function nextMonth(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

const percentChange = (now: number, before: number): number | null => (before === 0 ? null : Math.round(((now - before) / before) * 1000) / 10);

// ---------------------------------------------------------------------------
// Filling the data panels (Neon). The other panels are filled in dashboard-tool.ts.
// ---------------------------------------------------------------------------

export type Period = { from?: string; to?: string };

const CHART_QUESTION: Record<(typeof CHART_BY)[number], QuestionName> = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
  category: "revenue_by_category",
  city: "revenue_by_city",
};

const TITLES: Record<string, string> = {
  month: "Revenue by month",
  product: "Revenue by product",
  customer: "Revenue by customer",
  category: "Revenue by category",
  city: "Revenue by city",
};

const MONEY_COLUMN = /revenue|price|total|value/;
const label = (key: string): string => key.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase());

/** The first text column of a row: the name of the thing the row is about. */
function nameOf(row: Row): string {
  const value = Object.values(row).find((v) => typeof v === "string");
  return typeof value === "string" ? value : "";
}

export async function kpisPanel(query: Query, orgId: string, period: Period): Promise<Panel> {
  const now = (await answerQuestion(query, orgId, "average_order_value", { ...period, limit: 1 })).rows[0] ?? {};
  let before: Row = {};
  if (period.from && period.to) {
    before = (await answerQuestion(query, orgId, "average_order_value", { ...previousPeriod(period.from, period.to), limit: 1 })).rows[0] ?? {};
  }
  const compared = period.from !== undefined && period.to !== undefined;
  const item = (text: string, key: string, money: boolean) => ({
    label: text,
    value: Number(now[key] ?? 0),
    money,
    change_pct: compared ? percentChange(Number(now[key] ?? 0), Number(before[key] ?? 0)) : null,
  });
  return {
    kind: "kpis",
    title: "Key numbers",
    items: [item("Revenue", "revenue", true), item("Orders", "orders", false), item("Average order", "average_order_value", true)],
    ...(compared ? { note: `Change is against ${previousPeriod(period.from!, period.to!).from} to ${previousPeriod(period.from!, period.to!).to}.` } : {}),
  };
}

export async function chartPanel(query: Query, orgId: string, period: Period, by: (typeof CHART_BY)[number]): Promise<Panel> {
  const answer = await answerQuestion(query, orgId, CHART_QUESTION[by], { ...period, limit: by === "month" ? 24 : 10 });
  return {
    kind: "bars",
    title: TITLES[by] ?? "Revenue",
    bars: answer.rows.map((row) => ({ label: by === "month" ? String(row.month) : nameOf(row), value: Number(row.revenue ?? 0), estimate: false })),
    ...(by === "month" ? {} : { note: "The top 10." }),
  };
}

export async function tablePanel(query: Query, orgId: string, period: Period, of: (typeof TABLE_OF)[number]): Promise<Panel> {
  const answer = await answerQuestion(query, orgId, of, { ...period, limit: 10 });
  const keys = Object.keys(answer.rows[0] ?? {});
  return {
    kind: "table",
    title: answer.title,
    columns: keys.map((key) => ({ key, label: label(key), money: MONEY_COLUMN.test(key) })),
    rows: answer.rows as Record<string, string | number | boolean | null>[],
  };
}

/**
 * The last six months, and an estimate for the next one: the plain average of the last three.
 * Simple on purpose, so the user can check it by hand. It is labelled an estimate everywhere.
 */
export async function forecastPanel(query: Query, orgId: string, period: Period): Promise<Panel> {
  const answer = await answerQuestion(query, orgId, "monthly_revenue", { ...period, limit: 6 });
  const months = answer.rows.map((row) => ({ label: String(row.month), value: Number(row.revenue ?? 0), estimate: false }));
  const last = months.slice(-3);
  if (last.length < 3) {
    return { kind: "bars", title: "Sales forecast", bars: months, note: "At least 3 months of sales are needed for an estimate." };
  }
  const estimate = Math.round((last.reduce((sum, m) => sum + m.value, 0) / 3) * 100) / 100;
  const next = nextMonth(last[2]!.label);
  return {
    kind: "bars",
    title: "Sales forecast",
    bars: [...months, { label: next, value: estimate, estimate: true }],
    note: `${next} is an ESTIMATE: the average of ${last.map((m) => m.label).join(", ")}. It is not a promise.`,
  };
}

// ---------------------------------------------------------------------------
// The text the model reads (and every app that shows no screens)
// ---------------------------------------------------------------------------

const money = (n: number): string => `$${n.toFixed(2)}`;

export function describePanel(panel: Panel): string {
  switch (panel.kind) {
    case "kpis":
      return `${panel.title}: ${panel.items
        .map((i) => `${i.label} ${i.money ? money(i.value) : i.value}${i.change_pct === null ? "" : ` (${i.change_pct > 0 ? "+" : ""}${i.change_pct}%)`}`)
        .join(", ")}.`;
    case "bars":
      return panel.bars.length === 0
        ? `${panel.title}: no sales in this period.`
        : `${panel.title}: ${panel.bars.map((b) => `${b.label}${b.estimate ? " (estimate)" : ""} ${money(b.value)}`).join("; ")}.${panel.note ? ` ${panel.note}` : ""}`;
    case "table":
      return panel.rows.length === 0
        ? `${panel.title}: nothing in this period.`
        : `${panel.title}:\n${panel.rows.map((r) => `- ${panel.columns.map((c) => `${c.label}: ${c.money && typeof r[c.key] === "number" ? money(r[c.key] as number) : String(r[c.key])}`).join(", ")}`).join("\n")}`;
    case "list":
      return `${panel.title}:\n${panel.items.map((i) => `- ${i.label}: ${i.value}`).join("\n")}`;
  }
}
