/** How an order is checked and shown. Shared by create_order, get_order and the draft tools. */
import { z } from "zod";
import type { Row } from "./db";
import type { OrderDetail } from "./orders";

const lineShape = z.object({ line_no: z.number(), product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() });
export const orderDetailShape = z.object({
  order_no: z.string(),
  order_date: z.string(),
  customer: z.string(),
  customer_email: z.string(),
  lines: z.array(lineShape),
  total: z.number(),
  already_saved: z.boolean().optional(),
});

export const orderDateInput = z.iso
  .date()
  .optional()
  .describe(
    "The order date, as YYYY-MM-DD. Pass the user's own date for 'today' when you know it: left out, the server uses today's date in UTC, " +
      "which can be a day ahead of or behind the user's. It cannot be in the future.",
  );

/** The order's date (today, if none was given), or what is wrong with it. */
export function checkOrderDate(given?: string): { date: string } | { problem: string } {
  const today = new Date().toISOString().slice(0, 10);
  const date = given ?? today;
  // The server's clock is UTC. A user east of UTC can already be on "tomorrow",
  // so one day ahead of UTC is still today for someone, and is allowed.
  const latest = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (date > latest) return { problem: `The order date ${date} is in the future. Use today (${today}) or an earlier date.` };
  if (date < "2000-01-01") return { problem: `The order date ${date} is too far in the past. Check the year.` };
  return { date };
}

export function describeOrder(order: OrderDetail): string {
  const lines = order.lines.map((l) => ({ line: l.line_no, product: l.product, quantity: l.quantity, unit_price: l.unit_price, line_total: l.line_total }));
  return `Order ${order.order_no} on ${order.order_date} for ${order.customer} (${order.customer_email}). Total $${order.total.toFixed(2)}.\n\n${markdownTable(lines)}`;
}

/**
 * Rows as a Markdown table. The model reads this text (some clients show it
 * nothing else), so it must hold every value the user may ask about.
 */
export function markdownTable(rows: Row[], maxRows = 50): string {
  if (rows.length === 0) return "(no rows)";
  const columns = Object.keys(rows[0] ?? {});
  const shown = rows.slice(0, maxRows);
  const lines = [
    `| ${columns.join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...shown.map((r) => `| ${columns.map((c) => String(r[c] ?? "")).join(" | ")} |`),
  ];
  if (rows.length > shown.length) lines.push(`(${rows.length - shown.length} more rows not shown)`);
  return lines.join("\n");
}
