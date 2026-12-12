/**
 * Text helpers for tool answers. Every tool returns structured content for screens AND a short
 * text for the model (and for apps that show no screens). These keep that text the same everywhere.
 */

/** 1234.5 -> "1,234.50 USD". Amounts are stored in the company's own currency (company settings). */
export function money(amount: number, currency = "USD"): string {
  return `${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

/** Rounds to cents, so sums of many lines do not show 0.30000000000000004. */
export const cents = (amount: number): number => Math.round(amount * 100) / 100;

type Cell = string | number | boolean | null | undefined;

/**
 * A Markdown table of the first `limit` rows. A "|" or a line break inside a value would break
 * the table (or let typed text pose as a new row), so they are replaced.
 */
export function markdownTable(rows: Record<string, Cell>[], limit = 20): string {
  if (rows.length === 0) return "(none)";
  const keys = Object.keys(rows[0]!);
  const clean = (value: Cell) => String(value ?? "").replace(/[|\r\n]+/g, " ").slice(0, 120);
  const lines = [`| ${keys.join(" | ")} |`, `| ${keys.map(() => "---").join(" | ")} |`];
  for (const row of rows.slice(0, limit)) lines.push(`| ${keys.map((k) => clean(row[k])).join(" | ")} |`);
  if (rows.length > limit) lines.push(`(${rows.length - limit} more not shown)`);
  return lines.join("\n");
}

/** "PO-1001" from 1001, and back. */
export const poNo = (poId: number): string => `PO-${poId}`;
export function poIdOf(text: string): number | undefined {
  const match = /^\s*(?:PO-?)?(\d{4,9})\s*$/i.exec(text);
  const id = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(id) && id > 1000 ? id : undefined;
}
