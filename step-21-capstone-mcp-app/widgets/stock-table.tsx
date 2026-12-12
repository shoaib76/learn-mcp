/**
 * The stock table, shown with list_products: every product with its stock on hand, reorder point,
 * low or out flag, what is on order and its value. Filter buttons and "Next page" ask the server
 * again (list_products), so the numbers are always live and always this company's.
 */
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import type { z } from "zod";
import type { productPageShape } from "../src/inventory-view";
import { callTool, canCallTools, type Check, isObject, money, Notice, start } from "./shared/host";
import { KpiCards, StatusPill } from "./shared/parts";

type Page = z.infer<typeof productPageShape>;
type Show = Page["filters"]["show"];

const isPage: Check<Page> = (value): value is Page => isObject(value) && Array.isArray(value.products) && isObject(value.counts) && typeof value.currency === "string";

const FILTERS: { show: Show; label: string }[] = [
  { show: "all", label: "All" },
  { show: "low", label: "Low or out" },
  { show: "needs_reorder", label: "Needs reorder" },
];

function StockTable({ data, app }: { data: Page; app: App }) {
  const [page, setPage] = useState(data);
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const live = canCallTools(app);

  async function load(show: Show, at: number) {
    setBusy(true);
    setError(undefined);
    const args = { show, offset: at, ...(page.filters.search ? { search: page.filters.search } : {}), ...(page.filters.supplier ? { supplier: page.filters.supplier } : {}) };
    const next = await callTool(app, "list_products", args, isPage);
    setBusy(false);
    if ("error" in next) return setError(next.error);
    setPage(next.data);
    setOffset(at);
  }

  const { counts, currency } = page;
  return (
    <>
      <h1>Stock</h1>
      <p className="sub">
        {page.filters.search ? `Matching "${page.filters.search}". ` : ""}
        {page.filters.supplier ? `Supplier "${page.filters.supplier}". ` : ""}
        {page.total} shown{page.total > page.products.length ? `, ${offset + 1} to ${offset + page.products.length}` : ""}.
      </p>
      <KpiCards
        currency={currency}
        items={[
          { label: "Products", value: counts.products, money: false },
          { label: "Low", value: counts.low, money: false, warn: counts.low > 0 },
          { label: "Out of stock", value: counts.out, money: false, warn: counts.out > 0 },
          { label: "Need reordering", value: counts.needs_reorder, money: false, warn: counts.needs_reorder > 0 },
        ]}
      />
      {live && (
        <div className="row tabs" role="group" aria-label="Which products">
          {FILTERS.map((f) => (
            <button key={f.show} type="button" aria-pressed={page.filters.show === f.show} disabled={busy} onClick={() => load(f.show, 0)}>
              {f.label}
            </button>
          ))}
        </div>
      )}
      {page.products.length === 0 ? (
        <Notice kind="info">No products match.</Notice>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col" className="num">On hand</th>
                <th scope="col" className="num">Reorder at</th>
                <th scope="col" className="num">On order</th>
                <th scope="col">Status</th>
                <th scope="col">Supplier</th>
                <th scope="col" className="num">Value</th>
              </tr>
            </thead>
            <tbody>
              {page.products.map((p) => (
                <tr key={p.sku} className={p.status === "ok" ? undefined : p.status}>
                  <td>
                    {p.name}
                    <br />
                    <span className="sub">{p.sku}</span>
                  </td>
                  <td className="num">{p.on_hand.toLocaleString("en-US")}</td>
                  <td className="num">{p.reorder_point.toLocaleString("en-US")}</td>
                  <td className="num">{p.on_order ? p.on_order.toLocaleString("en-US") : ""}</td>
                  <td>
                    <StatusPill status={p.status} />
                  </td>
                  <td>{p.supplier}</td>
                  <td className="num">{money(p.stock_value, currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {error && <Notice kind="error">{error}</Notice>}
      {live && (
        <div className="row spread">
          <button type="button" disabled={busy || offset === 0} onClick={() => load(page.filters.show, Math.max(0, offset - 25))}>
            Previous
          </button>
          <button type="button" disabled={busy || page.next_offset === null} onClick={() => page.next_offset !== null && load(page.filters.show, page.next_offset)}>
            {busy ? "Loading…" : "Next page"}
          </button>
        </div>
      )}
      {counts.needs_reorder > 0 && <p className="sub">To restock, ask the chat for the reorder form.</p>}
    </>
  );
}

start("stockroom-stock-table", isPage, StockTable);
