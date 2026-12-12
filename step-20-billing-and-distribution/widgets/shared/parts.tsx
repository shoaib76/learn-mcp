/**
 * The widget library (step 19): small parts with the same kind of props, used by every
 * screen. The dashboard puts any of them together; the sales chart uses two of them.
 *
 *   KpiCards   big numbers, each with an optional change in percent
 *   BarChart   one bar per row, with an optional "estimate" bar
 *   DataTable  rows and columns, money columns right-aligned in dollars
 *   InfoList   short label-and-text lines
 *
 * Every part takes plain data and draws text with React, which escapes it: text from the
 * database (a customer name, a playbook line) is shown as text and never run as page code
 * (book lesson 20.7). Colours and fonts come from the host's theme (styles.css).
 */
import { dateLabel, money, wholeMoney } from "./host";

export type Kpi = { label: string; value: number; money: boolean; change_pct: number | null };

export function KpiCards({ items }: { items: Kpi[] }) {
  return (
    <div className="tiles">
      {items.map((item) => (
        <div className="tile" key={item.label}>
          <b>{item.money ? money(item.value) : item.value.toLocaleString("en-US")}</b>
          <span>
            {item.label}
            {item.change_pct !== null && (
              <em className={item.change_pct >= 0 ? "up" : "down"}>
                {" "}
                {item.change_pct >= 0 ? "▲" : "▼"} {Math.abs(item.change_pct)}%
              </em>
            )}
          </span>
        </div>
      ))}
    </div>
  );
}

export type Bar = { label: string; value: number; estimate?: boolean; extra?: string };

/** "2026-11" looks like a month: show it as "Nov 2026". Anything else is shown as it is. */
const barLabel = (label: string): string => (/^\d{4}-\d{2}$/.test(label) ? dateLabel(label) : label);

export function BarChart({ bars, title }: { bars: Bar[]; title: string }) {
  const highest = Math.max(1, ...bars.map((bar) => bar.value));
  return (
    <ul className="bars" aria-label={title}>
      {bars.map((bar, index) => (
        // tabIndex: the details that appear on hover also appear with the keyboard.
        <li key={`${bar.label}-${index}`} tabIndex={0} className={bar.estimate ? "estimate" : undefined}>
          <span className="name">
            {barLabel(bar.label)}
            {bar.estimate ? " (estimate)" : ""}
          </span>
          <div className="track" aria-hidden="true">
            <div className="fill" style={{ width: `${(bar.value / highest) * 100}%` }} />
          </div>
          <span className="num">{wholeMoney(bar.value)}</span>
          <span className="more">
            {money(bar.value)}
            {bar.extra ? ` · ${bar.extra}` : ""}
          </span>
        </li>
      ))}
    </ul>
  );
}

export type Column = { key: string; label: string; money: boolean };
export type Cell = string | number | boolean | null | undefined;

export function DataTable({ columns, rows }: { columns: Column[]; rows: Record<string, Cell>[] }) {
  const show = (column: Column, value: Cell): string =>
    value === null || value === undefined ? "" : column.money && typeof value === "number" ? money(value) : typeof value === "number" ? value.toLocaleString("en-US") : String(value);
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
