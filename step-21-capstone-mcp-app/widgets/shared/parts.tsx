/**
 * The widget library: small parts with the same kind of props, used by every screen. The
 * dashboard puts any of them together; the other screens use some of them.
 *
 *   KpiCards   big numbers, a warning colour where something needs attention
 *   BarChart   one bar per row, in money or in units
 *   DataTable  rows and columns, money columns right-aligned
 *   InfoList   short label-and-text lines
 *   StatusPill a coloured word for a stock or order status
 *
 * Every part takes plain data and draws text with React, which escapes it: text from the
 * database (a product name, a supplier's terms, a purchase-order note) is shown as text and never
 * run as page code (book lesson 20.7). Colours and fonts come from the host's theme (styles.css).
 */
import { dateLabel, money, wholeMoney } from "./host";

export type Kpi = { label: string; value: number; money: boolean; warn?: boolean };

export function KpiCards({ items, currency }: { items: Kpi[]; currency: string }) {
  return (
    <div className="tiles">
      {items.map((item) => (
        <div className={item.warn ? "tile warn" : "tile"} key={item.label}>
          <b>{item.money ? wholeMoney(item.value, currency) : item.value.toLocaleString("en-US")}</b>
          <span>{item.label}</span>
        </div>
      ))}
    </div>
  );
}

export type Bar = { label: string; value: number };

/** "2026-11-30" looks like a date: show it as "Nov 30, 2026". Anything else is shown as it is. */
const barLabel = (label: string): string => (/^\d{4}-\d{2}(-\d{2})?$/.test(label) ? dateLabel(label) : label);

export function BarChart({ bars, title, isMoney, currency }: { bars: Bar[]; title: string; isMoney: boolean; currency: string }) {
  const highest = Math.max(1, ...bars.map((bar) => bar.value));
  const show = (value: number) => (isMoney ? wholeMoney(value, currency) : value.toLocaleString("en-US"));
  return (
    <ul className="bars" aria-label={title}>
      {bars.map((bar, index) => (
        <li key={`${bar.label}-${index}`} tabIndex={0}>
          <span className="name">{barLabel(bar.label)}</span>
          <div className="track" aria-hidden="true">
            <div className="fill" style={{ width: `${(bar.value / highest) * 100}%` }} />
          </div>
          <span className="num">{show(bar.value)}</span>
          {isMoney && <span className="more">{money(bar.value, currency)}</span>}
        </li>
      ))}
    </ul>
  );
}

export type Column = { key: string; label: string; money: boolean };
export type Cell = string | number | boolean | null | undefined;

export function DataTable({ columns, rows, currency = "USD" }: { columns: Column[]; rows: Record<string, Cell>[]; currency?: string }) {
  const show = (column: Column, value: Cell): string =>
    value === null || value === undefined
      ? ""
      : column.money && typeof value === "number"
        ? money(value, currency)
        : typeof value === "number"
          ? value.toLocaleString("en-US")
          : String(value);
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            {columns.map((column) => (
              <th scope="col" key={column.key} className={column.money ? "num" : undefined}>
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>
              {columns.map((column) => (
                <td key={column.key} className={column.money || typeof row[column.key] === "number" ? "num" : undefined}>
                  {show(column, row[column.key])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function InfoList({ items }: { items: { label: string; value: string }[] }) {
  return (
    <dl className="info">
      {items.map((item, index) => (
        <div key={`${item.label}-${index}`}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

const TONE: Record<string, "good" | "warn" | "bad" | "plain"> = {
  ok: "good",
  low: "warn",
  out: "bad",
  awaiting_approval: "warn",
  approved: "plain",
  sent: "plain",
  overdue: "bad",
  received: "good",
  rejected: "bad",
  cancelled: "plain",
  expired: "bad",
};

/** A status word with a colour, and the word itself (never colour alone). */
export function StatusPill({ status }: { status: string }) {
  return <span className={`pill ${TONE[status] ?? "plain"}`}>{status.replace("_", " ")}</span>;
}
