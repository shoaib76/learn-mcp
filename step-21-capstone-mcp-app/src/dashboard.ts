/**
 * The inventory dashboard (the step 19 pattern): the model reads what the user asked, picks up to
 * four PANELS from a fixed list (an "approved parts" screen, book lesson 20.10), and
 * show_inventory_dashboard fills them with this company's live data.
 *
 * The model chooses WHAT to show; it never writes the page or the query. Every panel runs
 * reviewed SQL for the caller's company only, and the widget draws it with fixed, tested code.
 *
 * Every panel comes out in one of four shapes, the widget library's parts:
 *   kpis    big numbers
 *   bars    a bar chart
 *   table   rows and columns
 *   list    short lines of text
 */
import { z } from "zod";
import type { Query, Row } from "./db";
import { cents, money, poNo } from "./format";

// ---------------------------------------------------------------------------
// What the model may ask for
// ---------------------------------------------------------------------------

export const CHART_BY = ["supplier_value", "weekly_sales", "weekly_receipts"] as const;
export const TABLE_OF = ["low_stock", "top_sellers", "slow_movers", "open_orders", "overdue_orders", "recent_changes"] as const;

export const panelRequest = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("kpis").describe("Products, low, out of stock, stock value, open purchase orders and overdue deliveries.") }),
  z.object({
    kind: z.literal("chart"),
    by: z.enum(CHART_BY).describe("supplier_value: stock value per supplier; weekly_sales: units sold per week (12 weeks); weekly_receipts: units delivered per week (12 weeks)."),
  }),
  z.object({ kind: z.literal("table"), of: z.enum(TABLE_OF).describe("Which list to show as a table.") }),
  z.object({ kind: z.literal("my_work").describe("The user's own work: their purchase-order draft, their open orders, and (for managers) orders waiting for approval.") }),
]);
export type PanelRequest = z.infer<typeof panelRequest>;

// ---------------------------------------------------------------------------
// What the widget draws
// ---------------------------------------------------------------------------

const cell = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const panelShape = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("kpis"),
    title: z.string(),
    items: z.array(z.object({ label: z.string(), value: z.number(), money: z.boolean(), warn: z.boolean() })),
    note: z.string().optional(),
  }),
  z.object({
    kind: z.literal("bars"),
    title: z.string(),
    money: z.boolean(),
    bars: z.array(z.object({ label: z.string(), value: z.number() })),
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

export const dashboardShape = z.object({ title: z.string(), currency: z.string(), panels: z.array(panelShape) });
export type Dashboard = z.infer<typeof dashboardShape>;

// ---------------------------------------------------------------------------
// Filling the data panels (Neon). my_work is filled in dashboard-tool.ts.
// ---------------------------------------------------------------------------

/** On hand per product, for one company ($1). */
const ON_HAND = `
  SELECT p.product_id, p.sku, p.name, p.reorder_point, p.unit_cost, p.supplier_id,
         coalesce((SELECT sum(m.quantity) FROM stock_movements m WHERE m.org_id = p.org_id AND m.product_id = p.product_id), 0)::int AS on_hand
    FROM products p WHERE p.org_id = $1`;

export async function kpisPanel(query: Query, orgId: string): Promise<Panel> {
  const [row] = await query(
    `WITH s AS (${ON_HAND})
     SELECT count(*)::int AS products,
            count(*) FILTER (WHERE on_hand > 0 AND on_hand <= reorder_point)::int AS low,
            count(*) FILTER (WHERE on_hand <= 0)::int AS out,
            coalesce(sum(greatest(on_hand, 0) * unit_cost), 0)::float8 AS value,
            (SELECT count(*) FROM purchase_orders o WHERE o.org_id = $1 AND o.status IN ('awaiting_approval', 'approved', 'sent'))::int AS open_orders,
            (SELECT count(*) FROM purchase_orders o WHERE o.org_id = $1 AND o.status = 'sent' AND o.expected_by < current_date)::int AS overdue
       FROM s`,
    [orgId],
  );
  const n = (key: string) => Number(row?.[key] ?? 0);
  return {
    kind: "kpis",
    title: "Stock at a glance",
    items: [
      { label: "Products", value: n("products"), money: false, warn: false },
      { label: "Low", value: n("low"), money: false, warn: n("low") > 0 },
      { label: "Out of stock", value: n("out"), money: false, warn: n("out") > 0 },
      { label: "Stock value", value: cents(n("value")), money: true, warn: false },
      { label: "Open orders", value: n("open_orders"), money: false, warn: false },
      { label: "Overdue deliveries", value: n("overdue"), money: false, warn: n("overdue") > 0 },
    ],
  };
}

export async function chartPanel(query: Query, orgId: string, by: (typeof CHART_BY)[number]): Promise<Panel> {
  if (by === "supplier_value") {
    const rows = await query(
      `WITH s AS (${ON_HAND})
       SELECT sp.name AS label, coalesce(sum(greatest(s.on_hand, 0) * s.unit_cost), 0)::float8 AS value
         FROM s JOIN suppliers sp ON sp.org_id = $1 AND sp.supplier_id = s.supplier_id
        GROUP BY sp.name ORDER BY value DESC LIMIT 12`,
      [orgId],
    );
    return { kind: "bars", title: "Stock value by supplier", money: true, bars: rows.map((r) => ({ label: String(r.label), value: cents(Number(r.value)) })) };
  }
  const kind = by === "weekly_sales" ? "sold" : "received";
  const rows = await query(
    `SELECT to_char(w.week, 'YYYY-MM-DD') AS label,
            coalesce((SELECT abs(sum(m.quantity)) FROM stock_movements m
                       WHERE m.org_id = $1 AND m.kind = $2 AND m.created_at >= w.week AND m.created_at < w.week + interval '7 days'), 0)::int AS value
       FROM generate_series(date_trunc('week', now()) - interval '11 weeks', date_trunc('week', now()), interval '1 week') AS w(week)
      ORDER BY w.week`,
    [orgId, kind],
  );
  return {
    kind: "bars",
    title: by === "weekly_sales" ? "Units sold per week" : "Units delivered per week",
    money: false,
    bars: rows.map((r) => ({ label: String(r.label), value: Number(r.value) })),
    note: "Each bar is a week starting on Monday; the last bar is this week so far.",
  };
}

type Column = { key: string; label: string; money: boolean };
const col = (key: string, label: string, isMoney = false): Column => ({ key, label, money: isMoney });

export async function tablePanel(query: Query, orgId: string, of: (typeof TABLE_OF)[number]): Promise<Panel> {
  const table = (title: string, columns: Column[], rows: Row[], note?: string): Panel => ({
    kind: "table",
    title,
    columns,
    rows: rows.map((r) => Object.fromEntries(columns.map((c) => [c.key, toCell(r[c.key])]))),
    ...(note ? { note } : {}),
  });
  switch (of) {
    case "low_stock":
      return table(
        "Low and out of stock",
        [col("sku", "SKU"), col("name", "Product"), col("on_hand", "On hand"), col("reorder_point", "Reorder at"), col("on_order", "On order")],
        await query(
          `WITH s AS (${ON_HAND})
           SELECT sku, name, on_hand, reorder_point,
                  coalesce((SELECT sum(l.quantity) FROM purchase_order_lines l JOIN purchase_orders o ON o.org_id = l.org_id AND o.po_id = l.po_id
                             WHERE l.org_id = $1 AND l.product_id = s.product_id AND o.status IN ('awaiting_approval', 'approved', 'sent')), 0)::int AS on_order
             FROM s WHERE on_hand <= reorder_point ORDER BY on_hand - reorder_point, name LIMIT 15`,
          [orgId],
        ),
      );
    case "top_sellers":
      return table(
        "Top sellers, last 30 days",
        [col("sku", "SKU"), col("name", "Product"), col("sold", "Units sold"), col("on_hand", "On hand")],
        await query(
          `WITH s AS (${ON_HAND})
           SELECT s.sku, s.name, s.on_hand, (-sum(m.quantity))::int AS sold
             FROM s JOIN stock_movements m ON m.org_id = $1 AND m.product_id = s.product_id AND m.kind = 'sold' AND m.created_at > now() - interval '30 days'
            GROUP BY s.sku, s.name, s.on_hand ORDER BY sold DESC LIMIT 10`,
          [orgId],
        ),
      );
    case "slow_movers":
      return table(
        "Slow movers: nothing sold in 30 days",
        [col("sku", "SKU"), col("name", "Product"), col("on_hand", "On hand"), col("value", "Value tied up", true)],
        await query(
          `WITH s AS (${ON_HAND})
           SELECT sku, name, on_hand, (greatest(on_hand, 0) * unit_cost)::float8 AS value FROM s
            WHERE on_hand > 0 AND NOT EXISTS (SELECT 1 FROM stock_movements m WHERE m.org_id = $1 AND m.product_id = s.product_id AND m.kind = 'sold' AND m.created_at > now() - interval '30 days')
            ORDER BY value DESC LIMIT 10`,
          [orgId],
        ),
        "Cash sitting on the shelf. Consider a promotion, or lowering the reorder quantity.",
      );
    case "open_orders":
    case "overdue_orders": {
      const overdue = of === "overdue_orders";
      const rows = await query(
        `SELECT o.po_id, s.name AS supplier, o.status, o.expected_by::text AS expected_by, o.reminders,
                (SELECT coalesce(sum(l.quantity * l.unit_cost), 0)::float8 FROM purchase_order_lines l WHERE l.org_id = o.org_id AND l.po_id = o.po_id) AS total
           FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
          WHERE o.org_id = $1 AND ${overdue ? "o.status = 'sent' AND o.expected_by < current_date" : "o.status IN ('awaiting_approval', 'approved', 'sent')"}
          ORDER BY o.po_id DESC LIMIT 15`,
        [orgId],
      );
      return table(
        overdue ? "Overdue deliveries" : "Open purchase orders",
        [col("po", "PO"), col("supplier", "Supplier"), col("status", "Status"), col("expected_by", "Expected by"), col("total", "Total", true)],
        rows.map((r) => ({ ...r, po: poNo(Number(r.po_id)), status: String(r.status).replace("_", " ") })),
        overdue && rows.length > 0 ? "Chase these suppliers, then book each delivery with confirm_delivery." : undefined,
      );
    }
    case "recent_changes":
      return table(
        "Recent stock changes",
        [col("date", "Date"), col("sku", "SKU"), col("kind", "Change"), col("quantity", "Units"), col("note", "Note")],
        await query(
          `SELECT to_char(m.created_at, 'YYYY-MM-DD') AS date, p.sku, m.kind, m.quantity, m.note
             FROM stock_movements m JOIN products p ON p.org_id = m.org_id AND p.product_id = m.product_id
            WHERE m.org_id = $1 ORDER BY m.created_at DESC, m.movement_id DESC LIMIT 15`,
          [orgId],
        ),
      );
  }
}

function toCell(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return Number(value);
  const text = String(value);
  return /^-?\d+(\.\d+)?$/.test(text) && text.length < 16 ? Number(text) : text;
}

/** The panel in words, for apps without screens (and for the model). */
export function describePanel(panel: Panel, currency: string): string {
  const show = (value: unknown, isMoney: boolean) => (isMoney && typeof value === "number" ? money(value, currency) : String(value ?? ""));
  switch (panel.kind) {
    case "kpis":
      return `${panel.title}: ${panel.items.map((i) => `${i.label} ${show(i.value, i.money)}`).join(", ")}.`;
    case "bars":
      return `${panel.title}: ${panel.bars.map((b) => `${b.label} ${show(b.value, panel.money)}`).join("; ")}.${panel.note ? ` ${panel.note}` : ""}`;
    case "table":
      return panel.rows.length === 0
        ? `${panel.title}: none.`
        : `${panel.title}:\n${panel.rows.map((r) => `- ${panel.columns.map((c) => `${c.label}: ${show(r[c.key], c.money)}`).join(", ")}`).join("\n")}${panel.note ? `\n${panel.note}` : ""}`;
    case "list":
      return `${panel.title}:\n${panel.items.map((i) => `- ${i.label}: ${i.value}`).join("\n")}${panel.note ? `\n${panel.note}` : ""}`;
  }
}
