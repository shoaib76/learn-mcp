/**
 * The order form, shown with open_order_form. "Save order" calls create_order through the host.
 *
 * There is no <form> tag on purpose: some hosts' sandboxes block form submission,
 * so the button does the work itself.
 */
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useRef, useState } from "react";
import type { OrderFormData } from "../src/order-form";
import type { OrderDetail } from "../src/orders";
import { callTool, canCallTools, type Check, isObject, money, Notice, start } from "./shared/host";

const isFormData: Check<OrderFormData> = (value): value is OrderFormData =>
  isObject(value) && typeof value.form_id === "string" && Array.isArray(value.customers) && Array.isArray(value.products) && isObject(value.prefill);
const isOrder: Check<OrderDetail> = (value): value is OrderDetail => isObject(value) && typeof value.order_no === "string";

type Line = { key: number; product: string; quantity: string };

/** Today on the user's own clock, as YYYY-MM-DD. */
function today(): string {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

/** A whole number from 1 to 10,000 (the same limits as create_order), or undefined. */
const quantityOf = (text: string): number | undefined => {
  const n = Number(text);
  return text.trim() !== "" && Number.isInteger(n) && n >= 1 && n <= 10_000 ? n : undefined;
};

function OrderForm({ data, app }: { data: OrderFormData; app: App }) {
  const nextKey = useRef(1);
  const newLine = (product = "", quantity = "1"): Line => ({ key: nextKey.current++, product, quantity });

  const [customer, setCustomer] = useState(data.prefill.customer_email ?? "");
  const [date, setDate] = useState(today);
  const [lines, setLines] = useState<Line[]>(() =>
    data.prefill.items.length > 0 ? data.prefill.items.map((item) => newLine(item.product, String(item.quantity))) : [newLine()],
  );
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [saved, setSaved] = useState<OrderDetail>();

  // Names can repeat; emails cannot.
  const customerLabel = (c: { name: string; email: string }) => (data.customers.filter((o) => o.name === c.name).length > 1 ? `${c.name} (${c.email})` : c.name);
  const priceOf = (name: string) => data.products.find((p) => p.name === name)?.list_price ?? 0;
  const total = lines.reduce((sum, line) => sum + priceOf(line.product) * (quantityOf(line.quantity) ?? 0), 0);
  const change = (key: number, part: Partial<Line>) => setLines((before) => before.map((line) => (line.key === key ? { ...line, ...part } : line)));

  function mistake(): string | undefined {
    if (!customer) return "Choose a customer.";
    if (!date) return "Choose a date.";
    if (lines.some((line) => !line.product)) return "Choose a product on every line, or remove the empty line.";
    if (lines.some((line) => quantityOf(line.quantity) === undefined)) return "Each quantity must be a whole number from 1 to 10,000.";
    return undefined;
  }

  async function save() {
    const wrong = mistake();
    setProblem(wrong);
    if (wrong || saving) return;
    setSaving(true);
    const items = lines.map((line) => ({ product: line.product, quantity: quantityOf(line.quantity)! }));
    const outcome = await callTool(app, "create_order", { customer, items, order_date: date, request_key: data.form_id }, isOrder);
    setSaving(false);
    if ("error" in outcome) {
      // The form's id makes a second try safe, even if the first one did reach the server.
      setProblem(outcome.unsure ? "The connection failed. Press Save order again: it will not be recorded twice." : outcome.error);
      return;
    }
    setProblem(undefined);
    setSaved(outcome.data);
    // Tell the model quietly, so it knows the order exists and does not record it again.
    if (app.getHostCapabilities()?.updateModelContext) {
      const text = `The user saved order ${outcome.data.order_no} with the order form: ${outcome.data.customer}, ${money(outcome.data.total)}. Do not record it again.`;
      app.updateModelContext({ content: [{ type: "text", text }] }).catch(() => {});
    }
  }

  if (saved) {
    return (
      <>
        <h1>Order {saved.order_no}</h1>
        <Notice kind="success">✓ {saved.already_saved ? "This form was already saved" : "Saved"} for {saved.customer} ({saved.customer_email})</Notice>
        {saved.already_saved && <p className="sub">For another order, ask for a new form in the chat.</p>}
        <table>
          <tbody>
            {saved.lines.map((line) => (
              <tr key={line.line_no}>
                <td>{line.product}</td>
                <td className="num">{line.quantity} × {money(line.unit_price)}</td>
                <td className="num">{money(line.line_total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="row spread"><span>Total</span><span className="total">{money(saved.total)}</span></div>
      </>
    );
  }
  if (data.customers.length === 0 || data.products.length === 0) {
    return <Notice kind="info">Your company needs at least one customer and one product before you can record an order.</Notice>;
  }
  if (!canCallTools(app)) {
    return <Notice kind="info">This app cannot save from a screen. Tell the chat the customer, products and quantities instead.</Notice>;
  }

  return (
    <>
      <h1>New order</h1>
      <p className="sub">Nothing is saved until you press Save order.</p>
      {data.prefill.not_found.length > 0 && <Notice kind="info">Not found, so please choose: {data.prefill.not_found.join(", ")}</Notice>}
      <label className="field">
        <span>Customer</span>
        <select value={customer} disabled={saving} onChange={(e) => setCustomer(e.target.value)}>
          <option value="">Choose a customer</option>
          {data.customers.map((c) => (
            <option key={c.email} value={c.email}>{customerLabel(c)}</option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>Order date</span>
        <input type="date" value={date} max={today()} disabled={saving} onChange={(e) => setDate(e.target.value)} />
      </label>
      <div className="lines-head">Products</div>
      {lines.map((line, index) => (
        <div className="order-line" key={line.key}>
          <select aria-label={`Product ${index + 1}`} value={line.product} disabled={saving} onChange={(e) => change(line.key, { product: e.target.value })}>
            <option value="">Choose a product</option>
            {data.products.map((p) => (
              // Each product can be on the order once.
              <option key={p.name} value={p.name} disabled={lines.some((other) => other.key !== line.key && other.product === p.name)}>
                {p.name} ({money(p.list_price)})
              </option>
            ))}
          </select>
          <input aria-label={`Quantity ${index + 1}`} type="number" min={1} max={10_000} value={line.quantity} disabled={saving} onChange={(e) => change(line.key, { quantity: e.target.value })} />
          <button type="button" aria-label={`Remove product ${index + 1}`} disabled={saving || lines.length === 1} onClick={() => setLines(lines.filter((l) => l.key !== line.key))}>
            ✕
          </button>
        </div>
      ))}
      <button type="button" disabled={saving || lines.length >= 20} onClick={() => setLines([...lines, newLine()])}>+ Add a product</button>
      {data.truncated && <p className="sub">Only the first 200 customers and products are listed. For others, ask in the chat.</p>}
      {problem && <Notice kind="error">{problem}</Notice>}
      <div className="row spread">
        <span className="total">Total {money(total)}</span>
        <button type="button" className="main" disabled={saving} onClick={save}>{saving ? "Saving…" : "Save order"}</button>
      </div>
    </>
  );
}

start("stockroom-order-form", isFormData, OrderForm);
