/** The orders table, shown with list_orders. Click an order to see its lines; "Show more" gets the next page. */
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { Fragment, useState } from "react";
import type { OrderDetail, OrderPage } from "../src/orders";
import { callTool, canCallTools, type Check, count, dateLabel, isObject, money, Notice, type Outcome, start } from "./shared/host";

const isPage: Check<OrderPage> = (value): value is OrderPage => isObject(value) && Array.isArray(value.orders);
const isOrder: Check<OrderDetail> = (value): value is OrderDetail => isObject(value) && Array.isArray(value.lines);

function OrdersTable({ data, app }: { data: OrderPage; app: App }) {
  const [orders, setOrders] = useState(data.orders);
  const [cursor, setCursor] = useState(data.next_cursor);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [openOrder, setOpenOrder] = useState<string>();
  const [details, setDetails] = useState<Record<string, Outcome<OrderDetail>>>({});
  const interactive = canCallTools(app);

  async function showMore() {
    setBusy(true);
    setError(undefined);
    // The same filters as the first page (the result says which they were), and the next cursor.
    const next = await callTool(app, "list_orders", { ...data.filters, cursor }, isPage);
    setBusy(false);
    if ("error" in next) return setError(next.error);
    setOrders((before) => [...before, ...next.data.orders]);
    setCursor(next.data.next_cursor);
  }

  async function toggle(orderNo: string) {
    if (openOrder === orderNo) return setOpenOrder(undefined);
    setOpenOrder(orderNo);
    const known = details[orderNo];
    if (known && "data" in known) return;
    const outcome = await callTool(app, "get_order", { order_no: orderNo }, isOrder);
    setDetails((before) => ({ ...before, [orderNo]: outcome }));
  }

  const { from, to, customer, product } = data.filters ?? {};
  const filters = [customer && `customer “${customer}”`, product && `product “${product}”`, from && `from ${dateLabel(from)}`, to && `to ${dateLabel(to)}`].filter(Boolean);

  return (
    <>
      <h1>Orders</h1>
      <p className="sub">
        {data.matching ? `${count(data.matching.orders, "order")} · ${money(data.matching.revenue)}` : "More orders"}
        {filters.length > 0 && ` · ${filters.join(", ")}`}
      </p>
      {orders.length === 0 ? (
        <Notice kind="info">No orders match.</Notice>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col" className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((order) => (
                <Fragment key={order.order_no}>
                  <tr>
                    <td className="nowrap">
                      {interactive ? (
                        <button type="button" className="link" aria-expanded={openOrder === order.order_no} onClick={() => toggle(order.order_no)}>
                          {order.order_no}
                        </button>
                      ) : (
                        order.order_no
                      )}
                    </td>
                    <td className="nowrap">{dateLabel(order.order_date)}</td>
                    <td>{order.customer}</td>
                    <td className="num">{money(order.total)}</td>
                  </tr>
                  {openOrder === order.order_no && (
                    <tr className="detail">
                      <td colSpan={4}>
                        <Lines outcome={details[order.order_no]} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {error && <Notice kind="error">{error}</Notice>}
      <div className="row spread">
        <span className="sub">{data.matching ? `Showing ${orders.length} of ${data.matching.orders}` : `Showing ${orders.length}`}</span>
        {cursor && interactive && (
          <button type="button" disabled={busy} onClick={showMore}>
            {busy ? "Loading…" : "Show more"}
          </button>
        )}
      </div>
    </>
  );
}

function Lines({ outcome }: { outcome: Outcome<OrderDetail> | undefined }) {
  if (!outcome) return <>Loading…</>;
  if ("error" in outcome) return <Notice kind="error">{outcome.error}</Notice>;
  return (
    <table>
      <thead>
        <tr>
          <th scope="col">Product</th>
          <th scope="col" className="num">Quantity</th>
          <th scope="col" className="num">Price</th>
          <th scope="col" className="num">Total</th>
        </tr>
      </thead>
      <tbody>
        {outcome.data.lines.map((line) => (
          <tr key={line.line_no}>
            <td>{line.product}</td>
            <td className="num">{line.quantity}</td>
            <td className="num">{money(line.unit_price)}</td>
            <td className="num">{money(line.line_total)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

start("stockroom-orders-table", isPage, OrdersTable);
