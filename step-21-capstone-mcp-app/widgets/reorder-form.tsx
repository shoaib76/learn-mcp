/**
 * The reorder form, shown with open_reorder_form: everything that needs reordering, grouped by
 * supplier, with the suggested quantity in a field the user can change (0 leaves a product out).
 * "Create purchase orders" calls create_purchase_orders through the host, with the form's id as
 * the request key, so pressing it again after a lost answer never orders twice.
 *
 * There is no <form> tag on purpose: some hosts' sandboxes block form submission.
 */
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import type { ReorderForm } from "../src/inventory-view";
import type { CreatedOrders } from "../src/po-view";
import { callTool, canCallTools, type Check, isObject, money, Notice, start } from "./shared/host";
import { StatusPill } from "./shared/parts";

const isForm: Check<ReorderForm> = (value): value is ReorderForm => isObject(value) && typeof value.form_id === "string" && Array.isArray(value.suggestions);
const isCreated: Check<CreatedOrders> = (value): value is CreatedOrders => isObject(value) && Array.isArray(value.orders);

/** A whole number from 0 to 100,000 (0 = leave it out), or undefined. */
const quantityOf = (text: string): number | undefined => {
  const n = Number(text);
  return text.trim() !== "" && Number.isInteger(n) && n >= 0 && n <= 100_000 ? n : undefined;
};

function Reorder({ data, app }: { data: ReorderForm; app: App }) {
  const [quantities, setQuantities] = useState<Record<string, string>>(() => Object.fromEntries(data.suggestions.map((s) => [s.sku, String(s.suggested)])));
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [created, setCreated] = useState<CreatedOrders>();
  const { currency } = data;

  const suppliers = [...new Set(data.suggestions.map((s) => s.supplier))];
  const costOf = (sku: string) => {
    const s = data.suggestions.find((x) => x.sku === sku)!;
    return (quantityOf(quantities[sku] ?? "") ?? 0) * s.unit_cost;
  };
  const total = data.suggestions.reduce((sum, s) => sum + costOf(s.sku), 0);

  async function create() {
    if (saving) return;
    if (data.suggestions.some((s) => quantityOf(quantities[s.sku] ?? "") === undefined)) return setProblem("Each quantity must be a whole number from 0 to 100,000.");
    const items = data.suggestions.map((s) => ({ product: s.sku, quantity: quantityOf(quantities[s.sku]!)! })).filter((i) => i.quantity > 0);
    if (items.length === 0) return setProblem("Every quantity is 0, so there is nothing to order.");
    setProblem(undefined);
    setSaving(true);
    const outcome = await callTool(app, "create_purchase_orders", { items, note, request_key: data.form_id }, isCreated);
    setSaving(false);
    if ("error" in outcome) {
      setProblem(outcome.unsure ? "The connection failed. Press the button again: it will not order twice." : outcome.error);
      return;
    }
    setCreated(outcome.data);
    // Tell the model quietly, so it knows the orders exist and does not make them again.
    if (app.getHostCapabilities()?.updateModelContext) {
      const text = `The user created purchase orders with the reorder form: ${outcome.data.orders.map((o) => `${o.po_no} (${o.supplier}, ${o.status})`).join(", ")}. Do not create them again.`;
      app.updateModelContext({ content: [{ type: "text", text }] }).catch(() => {});
    }
  }

  if (created) {
    const again = created.orders.every((o) => !o.is_new);
    return (
      <>
        <h1>Purchase orders created</h1>
        <Notice kind="success">✓ {again ? "These were already created from this form" : `${created.orders.length} order(s), one per supplier`}</Notice>
        <table>
          <tbody>
            {created.orders.map((o) => (
              <tr key={o.po_no}>
                <td>{o.po_no}</td>
                <td>{o.supplier}</td>
                <td>
                  <StatusPill status={o.status} />
                </td>
                <td className="num">{money(o.total, created.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="sub">Orders awaiting approval need a manager. Ask the chat to show one, for example "show {created.orders[0]?.po_no}".</p>
      </>
    );
  }
  if (data.suggestions.length === 0) return <Notice kind="success">Nothing needs reordering: every product is above its reorder point, counting what is on order.</Notice>;

  const live = canCallTools(app);
  return (
    <>
      <h1>Reorder</h1>
      <p className="sub">
        {data.suggestions.length} product(s) are low, counting what is already on order. Change any quantity (0 leaves it out). Nothing is ordered until you press the button.
      </p>
      {suppliers.map((supplier) => {
        const rows = data.suggestions.filter((s) => s.supplier === supplier);
        const subtotal = rows.reduce((sum, s) => sum + costOf(s.sku), 0);
        return (
          <section className="group" key={supplier}>
            <h2>
              <span>{supplier}</span>
              <span className="num">{money(subtotal, currency)}</span>
            </h2>
            <table>
              <thead>
                <tr>
                  <th scope="col">Product</th>
                  <th scope="col" className="num">On hand</th>
                  <th scope="col" className="num">Reorder at</th>
                  <th scope="col" className="num">Order</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((s) => (
                  <tr key={s.sku} className={s.on_hand <= 0 ? "out" : "low"}>
                    <td>
                      {s.name}
                      <br />
                      <span className="sub">
                        {s.sku} · {money(s.unit_cost, currency)} per {s.unit}
                        {s.on_order ? ` · ${s.on_order} already on order` : ""}
                      </span>
                    </td>
                    <td className="num">{s.on_hand}</td>
                    <td className="num">{s.reorder_point}</td>
                    <td className="num">
                      {live ? (
                        <input
                          className="qty"
                          aria-label={`Quantity of ${s.name}`}
                          type="number"
                          min={0}
                          max={100_000}
                          value={quantities[s.sku] ?? ""}
                          disabled={saving}
                          onChange={(e) => setQuantities({ ...quantities, [s.sku]: e.target.value })}
                        />
                      ) : (
                        s.suggested
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        );
      })}
      {live ? (
        <>
          <label className="field group">
            <span>Note for the managers and suppliers (optional)</span>
            <input type="text" maxLength={500} value={note} disabled={saving} onChange={(e) => setNote(e.target.value)} />
          </label>
          {problem && <Notice kind="error">{problem}</Notice>}
          <div className="row spread">
            <span className="total">Total {money(total, currency)}</span>
            <button type="button" className="main" disabled={saving} onClick={create}>
              {saving ? "Creating…" : `Create ${suppliers.length} purchase order${suppliers.length === 1 ? "" : "s"}`}
            </button>
          </div>
        </>
      ) : (
        <Notice kind="info">This app cannot order from a screen. Tell the chat which of these to order.</Notice>
      )}
    </>
  );
}

start("stockroom-reorder-form", isForm, Reorder);
