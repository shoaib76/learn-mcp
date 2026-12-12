/**
 * The purchase-order card, shown with get_purchase_order (and after approving or booking a
 * delivery): supplier, lines, total, where the order is and what happens next.
 *
 * Its buttons call the same tools the chat would (approve_purchase_order, confirm_delivery,
 * get_purchase_order), through the host, with the user's own sign-in: the server checks the role
 * again, so a staff member who somehow sees an Approve button is still refused. The card shows the
 * Approve button only when the server said can_approve.
 */
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import type { PoView } from "../src/po-view";
import { callTool, canCallTools, type Check, dateLabel, isObject, money, Notice, start } from "./shared/host";
import { InfoList, StatusPill } from "./shared/parts";

const isPo: Check<PoView> = (value): value is PoView => isObject(value) && typeof value.po_no === "string" && Array.isArray(value.lines);

function PoCard({ data, app }: { data: PoView; app: App }) {
  const [po, setPo] = useState(data);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [confirming, setConfirming] = useState<"approve" | "deliver">();
  const live = canCallTools(app);

  async function run(tool: string, label: string) {
    setBusy(label);
    setError(undefined);
    setConfirming(undefined);
    const next = await callTool(app, tool, { po_no: po.po_no }, isPo);
    setBusy(undefined);
    if ("error" in next) return setError(next.unsure ? "The connection failed. Refresh to see whether it went through." : next.error);
    setPo(next.data);
    if (tool !== "get_purchase_order" && app.getHostCapabilities()?.updateModelContext) {
      const text = `On the purchase-order card the user ${tool === "approve_purchase_order" ? "approved" : "booked the delivery of"} ${po.po_no}. It is now ${next.data.status}.`;
      app.updateModelContext({ content: [{ type: "text", text }] }).catch(() => {});
    }
  }

  const status = po.overdue ? "overdue" : po.status;
  const when = (iso: string | null) => (iso ? dateLabel(iso.slice(0, 10)) : "");
  return (
    <>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1>
          {po.po_no} · {po.supplier}
        </h1>
        <StatusPill status={status} />
      </div>
      <p className="sub">
        Made by {po.made_by} on {when(po.created_at)}
        {po.decided_by ? ` · ${po.status === "rejected" ? "rejected" : "approved"} by ${po.decided_by}` : ""}
        {po.expected_by ? ` · expected by ${dateLabel(po.expected_by)}` : ""}
      </p>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Product</th>
              <th scope="col" className="num">Quantity</th>
              {po.status === "received" && <th scope="col" className="num">Received</th>}
              <th scope="col" className="num">Cost</th>
              <th scope="col" className="num">Line total</th>
            </tr>
          </thead>
          <tbody>
            {po.lines.map((l) => (
              <tr key={l.line_no}>
                <td>
                  {l.product}
                  <br />
                  <span className="sub">{l.sku}</span>
                </td>
                <td className="num">{l.quantity.toLocaleString("en-US")}</td>
                {po.status === "received" && <td className="num">{l.received_quantity ?? ""}</td>}
                <td className="num">{money(l.unit_cost, po.currency)}</td>
                <td className="num">{money(l.line_total, po.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="row spread">
        <span>Total</span>
        <span className="total">{money(po.total, po.currency)}</span>
      </div>
      <h2 className="gap">Next</h2>
      <p>{po.next_step}</p>
      <InfoList
        items={[
          ...(po.note ? [{ label: "Note", value: po.note }] : []),
          ...(po.reminders ? [{ label: "Reminders", value: `${po.reminders}, the last on ${when(po.last_reminder_at)}` }] : []),
          { label: "Supplier email", value: po.supplier_email },
        ]}
      />
      {po.supplier_message && (
        <details className="group">
          <summary>The order text for {po.supplier}</summary>
          <pre className="message">{po.supplier_message}</pre>
        </details>
      )}
      {error && <Notice kind="error">{error}</Notice>}
      {live && (
        <div className="row spread">
          <button type="button" disabled={busy !== undefined} onClick={() => run("get_purchase_order", "refresh")}>
            {busy === "refresh" ? "Checking…" : "Refresh"}
          </button>
          {po.can_approve &&
            (confirming === "approve" ? (
              <span className="row">
                <span>Approve {money(po.total, po.currency)} to {po.supplier}?</span>
                <button type="button" onClick={() => setConfirming(undefined)}>No</button>
                <button type="button" className="main" disabled={busy !== undefined} onClick={() => run("approve_purchase_order", "approve")}>
                  {busy === "approve" ? "Approving…" : "Yes, approve"}
                </button>
              </span>
            ) : (
              <button type="button" className="main" disabled={busy !== undefined} onClick={() => setConfirming("approve")}>
                Approve
              </button>
            ))}
          {po.can_confirm_delivery &&
            (confirming === "deliver" ? (
              <span className="row">
                <span>Did everything arrive as ordered?</span>
                <button type="button" onClick={() => setConfirming(undefined)}>No, tell the chat</button>
                <button type="button" className="main" disabled={busy !== undefined} onClick={() => run("confirm_delivery", "deliver")}>
                  {busy === "deliver" ? "Booking…" : "Yes, book it"}
                </button>
              </span>
            ) : (
              <button type="button" className="main" disabled={busy !== undefined} onClick={() => setConfirming("deliver")}>
                Book delivery
              </button>
            ))}
        </div>
      )}
    </>
  );
}

start("stockroom-po-card", isPo, PoCard);
