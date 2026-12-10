/**
 * The TaskStatus screen: a report's progress, and then the report. Shown with get_report_status (step 14).
 * While the report is being made, the screen asks the server again every few seconds.
 */
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";
import type { Report, ReportRow, ReportStatus } from "../src/report-types";
import { callTool, canCallTools, type Check, count, dateLabel, isObject, money, Notice, start, wholeMoney } from "./shared/host";

const isRow: Check<ReportRow> = (value): value is ReportRow => isObject(value) && typeof value.report_id === "string" && typeof value.status === "string";
const isStopped: Check<{ stopped: boolean }> = (value): value is { stopped: boolean } => isObject(value) && typeof value.stopped === "boolean";

const EVERY_MS = 3000;
/** After five minutes the screen stops asking, and shows a button instead. */
const MAX_LOOKS = 100;

const LABELS: Record<ReportStatus, string> = {
  confirming: "Waiting for your answer",
  running: "Being made",
  waiting: "Ready, waiting for an admin's approval",
  published: "Published",
  refused: "Stopped",
  expired: "Nobody approved it in time",
  failed: "Failed",
  cancelled: "Cancelled",
};

function TaskStatus({ data, app }: { data: ReportRow; app: App }) {
  const [row, setRow] = useState(data);
  const [looks, setLooks] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const isOpen = row.status === "confirming" || row.status === "running";
  const canAsk = canCallTools(app);
  const watching = isOpen && canAsk && looks < MAX_LOOKS;

  async function look() {
    const next = await callTool(app, "get_report_status", { report_id: row.report_id }, isRow);
    setLooks((n) => n + 1);
    if ("error" in next) return setError(next.error);
    setError(undefined);
    setRow(next.data);
  }

  // Each look plans the next one, so there is never more than one at a time.
  useEffect(() => {
    if (!watching) return;
    const timer = setTimeout(look, EVERY_MS);
    return () => clearTimeout(timer);
  }, [watching, looks]);

  async function stop() {
    setBusy(true);
    const result = await callTool(app, "cancel_report", { report_id: row.report_id }, isStopped);
    setBusy(false);
    if ("error" in result) return setError(result.error);
    await look();
  }

  const percent = row.orders_expected > 0 ? Math.min(100, Math.round((row.orders_read / row.orders_expected) * 100)) : 0;

  return (
    <>
      <h1>Sales report, {row.from === row.to ? dateLabel(row.from) : `${dateLabel(row.from)} to ${dateLabel(row.to)}`}</h1>
      <p className="sub" role="status">{LABELS[row.status]}</p>
      {row.status === "confirming" && <Notice kind="info">Answer the question in the chat to start the report.</Notice>}
      {row.status === "running" && (
        <>
          <div className="progress" role="progressbar" aria-label="Orders read" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <div style={{ width: `${percent}%` }} />
          </div>
          <p className="sub">{row.step}. {row.orders_read} of {count(row.orders_expected, "order")}.</p>
        </>
      )}
      {row.reason && <Notice kind={row.status === "failed" ? "error" : "info"}>{row.reason}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}
      {isOpen && canAsk && (
        <div className="row">
          <button type="button" disabled={busy} onClick={stop}>Stop the report</button>
          {!watching && <button type="button" onClick={() => setLooks(0)}>Check again</button>}
        </div>
      )}
      {isOpen && !canAsk && <p className="sub">Ask in the chat to see how far it is.</p>}
      {row.report && <ReportView report={row.report} />}
    </>
  );
}

function ReportView({ report }: { report: Report }) {
  const highest = Math.max(1, ...report.months.map((m) => m.revenue));
  return (
    <>
      <div className="tiles">
        <div className="tile"><b>{wholeMoney(report.revenue)}</b><span>Revenue</span></div>
        <div className="tile"><b>{report.orders.toLocaleString("en-US")}</b><span>Orders</span></div>
        <div className="tile"><b>{money(report.average_order_value)}</b><span>Average order</span></div>
      </div>
      <h2>Revenue by month</h2>
      <ul className="bars" aria-label="Revenue by month">
        {report.months.map((m) => (
          <li key={m.month} tabIndex={0}>
            <span className="name">{dateLabel(m.month)}</span>
            <div className="track" aria-hidden="true">
              <div className="fill" style={{ width: `${(m.revenue / highest) * 100}%` }} />
            </div>
            <span className="num">{wholeMoney(m.revenue)}</span>
            <span className="more">{money(m.revenue)} · {count(m.orders, "order")}</span>
          </li>
        ))}
      </ul>
      <Best title="Best products" rows={report.top_products} />
      <Best title="Best customers" rows={report.top_customers} />
    </>
  );
}

function Best({ title, rows }: { title: string; rows: { name: string; revenue: number }[] }) {
  return (
    <>
      <h2 className="gap">{title}</h2>
      <table>
        <thead>
          <tr><th scope="col">Name</th><th scope="col" className="num">Revenue</th></tr>
        </thead>
        <tbody>
          {rows.slice(0, 5).map((r, index) => (
            <tr key={index}><td>{r.name}</td><td className="num">{money(r.revenue)}</td></tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

start("stockroom-task-status", isRow, TaskStatus);
