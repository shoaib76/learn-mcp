/**
 * The SQL behind the step 6 tools: list_orders, get_order, get_sales_summary
 * and create_order.
 *
 * Fixed SQL again, with every value as a parameter. $1 is always the caller's
 * company. Each function gets a `query` that forTenant (tenant.ts) has opened
 * for that company, so the database's row-level security applies as well:
 * two guards, and either one alone keeps companies apart.
 */
import type { Query, Row } from "./db";
import { recordOrderEvents } from "./events";
import { answerQuestion, type QuestionName } from "./questions";

/** A mistake the model can fix (an unknown product, a bad cursor...). Its message is safe to show. */
export class UserFacingError extends Error {}

// ---------------------------------------------------------------------------
// list_orders: filters and cursor pagination
// ---------------------------------------------------------------------------

export type OrderFilters = { from?: string; to?: string; customer?: string; product?: string };
export type OrderSummary = { order_no: string; order_date: string; customer: string; lines: number; total: number };
export type OrderPage = {
  orders: OrderSummary[];
  /** Pass this back as `cursor` to get the next page. Absent on the last page. */
  next_cursor?: string;
  /** Only on the first page: how many orders match the filters, and their total value. */
  matching?: { orders: number; revenue: number };
  /** What the tool was asked for. The orders table (step 9) sends it back to get the next page. */
  filters?: OrderFilters & { limit?: number };
};

/**
 * Orders newest first. The cursor remembers the last order shown (its date and
 * id), and the next page starts right after it ("keyset" paging). Unlike
 * OFFSET, this stays fast on page 100, and never skips or repeats an order
 * when a new one is added while someone is paging.
 */
export async function listOrders(query: Query, orgId: string, filters: OrderFilters, limit: number, cursor?: string): Promise<OrderPage> {
  const after = cursor ? decodeCursor(cursor) : undefined;
  const params = [
    orgId,
    filters.from ?? "1900-01-01",
    filters.to ?? "9999-12-31",
    filters.customer ? contains(filters.customer) : null,
    filters.product ? contains(filters.product) : null,
  ];
  const where = `
 WHERE o.org_id = $1
   AND o.order_date BETWEEN $2::date AND $3::date
   AND ($4::text IS NULL OR cu.name ILIKE $4 OR cu.email ILIKE $4)
   AND ($5::text IS NULL OR EXISTS (
         SELECT 1 FROM order_items fi
           JOIN products fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
          WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id AND fp.name ILIKE $5))`;

  // One row more than asked for tells us whether there is a next page.
  const rows = await query(
    `
SELECT o.order_id::text AS order_id, o.order_no, o.order_date::text AS order_date, cu.name AS customer,
       count(*)::int AS lines,
       round(sum(i.quantity * i.unit_price), 2)::float8 AS total
  FROM orders o
  JOIN customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  ${where}
   AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::bigint))
 GROUP BY o.order_id, o.order_no, o.order_date, cu.name
 ORDER BY o.order_date DESC, o.order_id DESC
 LIMIT $8::int`,
    [...params, after?.date ?? null, after?.id ?? null, limit + 1],
  );

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const result: OrderPage = {
    orders: page.map(({ order_id: _id, ...order }) => order as OrderSummary),
    ...(rows.length > limit && last ? { next_cursor: encodeCursor(String(last.order_date), String(last.order_id)) } : {}),
  };

  // The first page also says how big the whole list is, so the model can tell
  // the user "244 orders, showing 20" instead of paging through all of them.
  if (!after) {
    const [total] = await query(
      `
SELECT count(DISTINCT o.order_id)::int AS orders,
       coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS revenue
  FROM orders o
  JOIN customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  ${where}`,
      params,
    );
    result.matching = { orders: Number(total?.orders ?? 0), revenue: Number(total?.revenue ?? 0) };
  }
  return result;
}

// The cursor is opaque to the model: a label plus base64 of "date|id".
// We check every part when it comes back, so a made-up cursor is refused
// with a clear message instead of reaching the database.
const CURSOR_LABEL = "orders1.";

function encodeCursor(date: string, id: string): string {
  return CURSOR_LABEL + btoa(`${date}|${id}`).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): { date: string; id: string } {
  const bad = new UserFacingError("That cursor is not one this server gave out. Leave cursor out to start from the first page.");
  if (!cursor.startsWith(CURSOR_LABEL)) throw bad;
  let text: string;
  try {
    text = atob(cursor.slice(CURSOR_LABEL.length).replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    throw bad;
  }
  const match = /^(\d{4}-\d{2}-\d{2})\|(\d{1,18})$/.exec(text);
  if (!match?.[1] || !match[2]) throw bad;
  return { date: match[1], id: match[2] };
}

/** A pattern for ILIKE that finds `text` anywhere. %, _ and \ in the text are matched as themselves. */
function contains(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

// ---------------------------------------------------------------------------
// get_order: one order with its lines
// ---------------------------------------------------------------------------

export type OrderLine = { line_no: number; product: string; quantity: number; unit_price: number; line_total: number };
export type OrderDetail = { order_no: string; order_date: string; customer: string; customer_email: string; lines: OrderLine[]; total: number; /** true when this form was saved before, so nothing new was recorded */ already_saved?: boolean };

/**
 * The same "not found" text whether the order does not exist at all or
 * belongs to another company (book lesson 19.10): a different answer would
 * tell the caller that another company has that order number.
 */
export const orderNotFound = (orderNo: string) =>
  `No order ${orderNo} was found in your company. Check the order number, or use list_orders to find it.`;

export async function getOrder(query: Query, orgId: string, orderNo: string): Promise<OrderDetail | undefined> {
  const rows = await query(
    `
SELECT o.order_no, o.order_date::text AS order_date, cu.name AS customer, cu.email AS customer_email,
       i.line_no, p.name AS product, i.quantity, i.unit_price::float8 AS unit_price,
       round(i.quantity * i.unit_price, 2)::float8 AS line_total
  FROM orders o
  JOIN customers cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  JOIN products p    ON p.org_id = i.org_id AND p.product_id = i.product_id
 WHERE o.org_id = $1 AND o.order_no = $2
 ORDER BY i.line_no`,
    [orgId, orderNo],
  );
  const first = rows[0];
  if (!first) return undefined;
  const lines = rows.map((r) => ({
    line_no: Number(r.line_no),
    product: String(r.product),
    quantity: Number(r.quantity),
    unit_price: Number(r.unit_price),
    line_total: Number(r.line_total),
  }));
  return {
    order_no: String(first.order_no),
    order_date: String(first.order_date),
    customer: String(first.customer),
    customer_email: String(first.customer_email),
    lines,
    total: Math.round(lines.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100,
  };
}

// ---------------------------------------------------------------------------
// get_sales_summary: totals by month, product or customer
// ---------------------------------------------------------------------------

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

// Reuses three of answer_business_question's queries: one set of reviewed SQL, not two.
const QUESTION_FOR: Record<SummaryGroup, QuestionName> = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
};

export type SalesSummary = {
  group_by: SummaryGroup;
  from: string;
  to: string;
  totals: { orders: number; revenue: number; average_order_value: number };
  rows: Row[];
  /** The most rows asked for. As many rows as this means there may be more. */
  limit: number;
};

export async function salesSummary(
  query: Query,
  orgId: string,
  groupBy: SummaryGroup,
  options: { from?: string; to?: string; limit: number },
): Promise<SalesSummary> {
  const groups = await answerQuestion(query, orgId, QUESTION_FOR[groupBy], options);
  const totals = await answerQuestion(query, orgId, "average_order_value", { ...options, limit: 1 });
  const t = totals.rows[0] ?? {};
  return {
    group_by: groupBy,
    from: groups.from,
    to: groups.to,
    totals: { orders: Number(t.orders ?? 0), revenue: Number(t.revenue ?? 0), average_order_value: Number(t.average_order_value ?? 0) },
    rows: groups.rows,
    limit: options.limit,
  };
}

// ---------------------------------------------------------------------------
// create_order: one order and its lines, in one transaction
// ---------------------------------------------------------------------------

export type NewOrder = { customer: string; order_date: string; items: { product: string; quantity: number }[]; /** The order form's id (step 9): the same key never records two orders. */ request_key?: string };

/** The one customer with this name or email. The draft order (step 11) uses it too, to check names early. */
export async function findCustomer(query: Query, orgId: string, wanted: string): Promise<{ customer_id: string; name: string; email: string }> {
  // The customer, by email or exact name (ignoring upper and lower case).
  const customers = await query(
    `SELECT customer_id::text AS customer_id, name, email FROM customers
      WHERE org_id = $1 AND (lower(email) = lower($2) OR lower(name) = lower($2))
      ORDER BY customer_id`,
    [orgId, wanted.trim()],
  );
  if (customers.length === 0) {
    // The same words whether the customer is missing or another company's.
    throw new UserFacingError(
      `No customer called "${wanted}" was found in your company. Use the customer's exact name or email. ` +
        `answer_business_question with best_customers lists your customers. This tool does not create new customers.`,
    );
  }
  if (customers.length > 1) {
    throw new UserFacingError(`More than one customer matches "${wanted}". Use the customer's email instead.`);
  }
  const customer = customers[0]!;
  return { customer_id: String(customer.customer_id), name: String(customer.name), email: String(customer.email) };
}

export type Product = { product_id: string; name: string; list_price: number };

/** The products on an order, by lower-case name. */
export async function findProducts(query: Query, orgId: string, items: NewOrder["items"]): Promise<Map<string, Product>> {
  // The products, by exact name. Each product may appear once per order.
  const names = items.map((item) => item.product.trim().toLowerCase());
  const repeated = names.filter((name, index) => names.indexOf(name) !== index);
  if (repeated.length > 0) {
    throw new UserFacingError(`"${repeated[0]}" is listed more than once. Put each product once, with the total quantity.`);
  }
  const products = await query(
    `SELECT product_id::text AS product_id, name, list_price::float8 AS list_price
       FROM products WHERE org_id = $1 AND lower(name) = ANY ($2::text[])`,
    [orgId, names],
  );
  const byName = new Map(products.map((p) => [String(p.name).toLowerCase(), { product_id: String(p.product_id), name: String(p.name), list_price: Number(p.list_price) }]));
  const missing = items.filter((item) => !byName.has(item.product.trim().toLowerCase())).map((item) => `"${item.product}"`);
  if (missing.length > 0) {
    throw new UserFacingError(
      `No product called ${missing.join(", ")} was found in your company. Use exact product names. ` +
        `answer_business_question with top_products or slow_movers lists your products.`,
    );
  }
  return byName;
}

/** Makes everyone who adds orders to this company take turns, until the end of the transaction. */
export async function lockOrders(query: Query, orgId: string): Promise<void> {
  await query("SELECT pg_advisory_xact_lock(hashtext('create_order:' || $1))", [orgId]);
}

/** The number after the company's highest order number. Call lockOrders first. */
export async function nextOrderNumber(query: Query, orgId: string): Promise<number> {
  const [row] = await query("SELECT coalesce(max(substring(order_no FROM '^SO-([0-9]+)$')::int), 0) + 1 AS next FROM orders WHERE org_id = $1", [orgId]);
  return Number(row?.next);
}

/** 245 -> "SO-0245". Four digits or more. */
export const orderNumber = (n: number): string => `SO-${String(n).padStart(4, "0")}`;

/**
 * Writes the order and all its lines. It runs inside forTenant's transaction:
 * if anything below throws, NOTHING is saved (no order without lines, no half
 * an order). Every check that the model can fix throws a UserFacingError.
 *
 * From step 15 it also records the order.created event (and maybe sales.threshold_reached) in the
 * same transaction: no order without its event, and no event for an order that was rolled back.
 */
export async function createOrder(query: Query, orgId: string, order: NewOrder, userId: string): Promise<OrderDetail> {
  // Two create_order calls for one company at the same moment would both pick
  // the same next order number. This lock makes the second wait until the
  // first commits. It is released by itself at COMMIT or ROLLBACK.
  await lockOrders(query, orgId);

  // Saved before from the same form? Then that order is the answer. (The lock above
  // makes two saves at the same moment wait for each other, so the second one finds it.)
  if (order.request_key) {
    const [before] = await query("SELECT order_no FROM orders WHERE org_id = $1 AND request_key = $2", [orgId, order.request_key]);
    const saved = before && (await getOrder(query, orgId, String(before.order_no)));
    if (saved) return { ...saved, already_saved: true };
  }

  const customer = await findCustomer(query, orgId, order.customer);
  const byName = await findProducts(query, orgId, order.items);

  // The next order number for this company: SO-0245 after SO-0244.
  const orderNo = orderNumber(await nextOrderNumber(query, orgId));
  const [created] = await query(
    `INSERT INTO orders (org_id, order_no, customer_id, order_date, request_key)
     VALUES ($1, $2, $3::bigint, $4::date, $5)
     RETURNING order_id::text AS order_id, order_no`,
    [orgId, orderNo, customer.customer_id, order.order_date, order.request_key ?? null],
  );

  // Each line copies TODAY's list price into unit_price: the price paid,
  // frozen on the order (the copy kept on purpose in step 5).
  let lineNo = 0;
  for (const item of order.items) {
    const product = byName.get(item.product.trim().toLowerCase())!;
    lineNo += 1;
    await query(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       VALUES ($1, $2::bigint, $3, $4::bigint, $5, $6)`,
      [orgId, created!.order_id, lineNo, product.product_id, item.quantity, product.list_price],
    );
  }

  // Read it back inside the same transaction, so the answer shows what was saved.
  const saved = await getOrder(query, orgId, String(created!.order_no));
  if (!saved) throw new Error("The new order could not be read back");
  await recordOrderEvents(query, orgId, userId, { ...saved, lines: saved.lines.length });
  return saved;
}
