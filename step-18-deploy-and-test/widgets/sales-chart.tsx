/** The sales chart, shown with get_sales_summary. The buttons ask the server for another breakdown. */
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useRef, useState } from "react";
import type { SalesSummary, SummaryGroup } from "../src/orders";
import { callTool, canCallTools, type Check, count, dateLabel, isObject, money, Notice, start, wholeMoney } from "./shared/host";

const isSummary: Check<SalesSummary> = (value): value is SalesSummary => isObject(value) && Array.isArray(value.rows) && isObject(value.totals);

const TITLES: Record<SummaryGroup, string> = { month: "Revenue by month", product: "Revenue by product", customer: "Revenue by customer" };
const GROUPS = Object.keys(TITLES) as SummaryGroup[];

// "All time" reaches the widget as two dates far outside any real sale (src/questions.ts).
const FIRST = "1900-01-01";
const LAST = "9999-12-31";

function SalesChart({ data, app }: { data: SalesSummary; app: App }) {
  const [summary, setSummary] = useState(data);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [asTable, setAsTable] = useState(false);
  // The breakdowns we already have, so going back to one is instant.
  const known = useRef(new Map<SummaryGroup, SalesSummary>([[data.group_by, data]]));

  async function show(group: SummaryGroup) {
    setError(undefined);
    const ready = known.current.get(group);
    if (ready) return setSummary(ready);
    setBusy(true);
    const dates = { ...(data.from !== FIRST ? { from: data.from } : {}), ...(data.to !== LAST ? { to: data.to } : {}) };
    const next = await callTool(app, "get_sales_summary", { group_by: group, ...dates, limit: data.limit }, isSummary);
    setBusy(false);
    if ("error" in next) return setError(next.error);
    known.current.set(group, next.data);
    setSummary(next.data);
  }

  const { group_by: group, totals } = summary;
  const bars = summary.rows.map((row) => {
    const name = String(row[group] ?? "");
    const extra = row.orders !== undefined ? count(Number(row.orders), "order") : count(Number(row.units_sold ?? 0), "unit");
    return { name: group === "month" ? dateLabel(name) : name, revenue: Number(row.revenue ?? 0), extra };
  });
  const highest = Math.max(1, ...bars.map((bar) => bar.revenue));
  const period =
    data.from === FIRST && data.to === LAST
      ? "All time"
      : `${data.from === FIRST ? "First sale" : dateLabel(data.from)} to ${data.to === LAST ? "latest sale" : dateLabel(data.to)}`;

  return (
    <>
      <h1>{TITLES[group]}</h1>
      <p className="sub">{period} · US dollars</p>
      <div className="tiles">
        <div className="tile"><b>{wholeMoney(totals.revenue)}</b><span>Revenue</span></div>
        <div className="tile"><b>{totals.orders.toLocaleString("en-US")}</b><span>Orders</span></div>
        <div className="tile"><b>{money(totals.average_order_value)}</b><span>Average order</span></div>
      </div>
      <div className="row tabs">
        {canCallTools(app) &&
          GROUPS.map((g) => (
            <button type="button" key={g} aria-pressed={g === group} disabled={busy} onClick={() => show(g)}>
              By {g}
            </button>
          ))}
        <button type="button" className="link" onClick={() => setAsTable(!asTable)}>
          {asTable ? "Show as chart" : "Show as table"}
        </button>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {bars.length === 0 ? (
        <Notice kind="info">No sales in this period.</Notice>
      ) : asTable ? (
        <table>
          <thead>
            <tr><th scope="col">{group}</th><th scope="col">Sold</th><th scope="col" className="num">Revenue</th></tr>
          </thead>
          <tbody>
            {bars.map((bar, index) => (
              <tr key={`${group}-${index}`}><td>{bar.name}</td><td>{bar.extra}</td><td className="num">{money(bar.revenue)}</td></tr>
            ))}
          </tbody>
        </table>
      ) : (
        <ul className="bars" aria-label={TITLES[group]}>
          {bars.map((bar, index) => (
            // tabIndex: the details that appear on hover also appear with the keyboard.
            <li key={`${group}-${index}`} tabIndex={0}>
              <span className="name">{bar.name}</span>
              <div className="track" aria-hidden="true">
                <div className="fill" style={{ width: `${(bar.revenue / highest) * 100}%` }} />
              </div>
              <span className="num">{wholeMoney(bar.revenue)}</span>
              <span className="more">{money(bar.revenue)} · {bar.extra}</span>
            </li>
          ))}
        </ul>
      )}
      {bars.length >= summary.limit && <p className="sub">Only the {group === "month" ? "latest" : "top"} {count(bars.length, group)} may be shown. The totals above cover everything.</p>}
    </>
  );
}

start("stockroom-sales-chart", isSummary, SalesChart);
