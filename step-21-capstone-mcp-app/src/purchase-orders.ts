/**
 * Purchase orders: the data (migration 0002). The tools are in po-tools.ts, the approval and
 * delivery Workflow in po-workflow.ts.
 *
 *   awaiting_approval --approve--> approved --(Workflow sends it)--> sent --confirm_delivery--> received
 *          |                          |                               |
 *          +--reject--> rejected      +------cancel------> cancelled <+
 *          +--(nobody decides in time)--> expired
 *
 * Neon is the source of truth. Every change is ONE UPDATE that names the status it starts from
 * (WHERE status = ...), so two people clicking at once, or a Workflow step run twice, cannot
 * change an order twice: the second UPDATE finds nothing to change.
 */
import type { Query } from "./db";
import { cents, poNo } from "./format";
import { findProducts, OPEN_PO } from "./inventory";
import { UserFacingError } from "./results";
import type { TenantContext } from "./tenant";

export const PO_STATUSES = ["awaiting_approval", "approved", "sent", "received", "rejected", "cancelled", "expired"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];
export const isOpen = (status: string): boolean => (OPEN_PO as readonly string[]).includes(status);

/** The most products on one purchase order, and the most of one product. */
export const MAX_LINES = 30;
export const MAX_QUANTITY = 100_000;

export type PoLine = { line_no: number; sku: string; product: string; unit: string; quantity: number; unit_cost: number; line_total: number; received_quantity: number | null };

export type PurchaseOrder = {
  po_no: string;
  supplier: string;
  supplier_email: string;
  status: PoStatus;
  note: string;
  total: number;
  currency: string;
  created_at: string;
  /** User ids, for the tools to turn into names (members.ts). Not shown as ids. */
  created_by: string;
  decided_by: string | null;
  decided_at: string | null;
  sent_at: string | null;
  expected_by: string | null;
  received_at: string | null;
  received_by: string | null;
  reason: string | null;
  reminders: number;
  last_reminder_at: string | null;
  /** Sent, and the expected day has passed with no delivery. */
  overdue: boolean;
  lines: PoLine[];
};

const at = (value: unknown): string | null => (value == null ? null : new Date(String(value)).toISOString());

/** One purchase order of the company, or undefined: the same answer for "no such order" and "another company's". */
export async function readPurchaseOrder(query: Query, orgId: string, poId: number): Promise<PurchaseOrder | undefined> {
  const [row] = await query(
    `SELECT o.*, s.name AS supplier, s.email AS supplier_email, coalesce(c.currency, 'USD') AS currency,
            (o.status = 'sent' AND o.expected_by < current_date) AS overdue
       FROM purchase_orders o
       JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
       LEFT JOIN company_settings c ON c.org_id = o.org_id
      WHERE o.org_id = $1 AND o.po_id = $2`,
    [orgId, poId],
  );
  if (!row) return undefined;
  const lines = await query(
    `SELECT l.line_no, p.sku, p.name, p.unit, l.quantity, l.unit_cost::float8 AS unit_cost, l.received_quantity
       FROM purchase_order_lines l JOIN products p ON p.org_id = l.org_id AND p.product_id = l.product_id
      WHERE l.org_id = $1 AND l.po_id = $2 ORDER BY l.line_no`,
    [orgId, poId],
  );
  const poLines: PoLine[] = lines.map((l) => ({
    line_no: Number(l.line_no),
    sku: String(l.sku),
    product: String(l.name),
    unit: String(l.unit),
    quantity: Number(l.quantity),
    unit_cost: Number(l.unit_cost),
    line_total: cents(Number(l.quantity) * Number(l.unit_cost)),
    received_quantity: l.received_quantity == null ? null : Number(l.received_quantity),
  }));
  return {
    po_no: poNo(Number(row.po_id)),
    supplier: String(row.supplier),
    supplier_email: String(row.supplier_email),
    status: String(row.status) as PoStatus,
    note: String(row.note),
    total: cents(poLines.reduce((sum, l) => sum + l.line_total, 0)),
    currency: String(row.currency),
    created_at: at(row.created_at)!,
    created_by: String(row.created_by),
    decided_by: row.decided_by == null ? null : String(row.decided_by),
    decided_at: at(row.decided_at),
    sent_at: at(row.sent_at),
    expected_by: row.expected_by == null ? null : at(row.expected_by)!.slice(0, 10),
    received_at: at(row.received_at),
    received_by: row.received_by == null ? null : String(row.received_by),
    reason: row.reason == null ? null : String(row.reason),
    reminders: Number(row.reminders),
    last_reminder_at: at(row.last_reminder_at),
    overdue: row.overdue === true,
    lines: poLines,
  };
}

/** Like readPurchaseOrder, but a clear error when there is none. */
export async function mustRead(query: Query, orgId: string, poId: number): Promise<PurchaseOrder> {
  const order = await readPurchaseOrder(query, orgId, poId);
  if (!order) throw new UserFacingError(`No purchase order ${poNo(poId)} in your company. Use list_purchase_orders to see them.`);
  return order;
}

export type PoSummary = { po_no: string; supplier: string; status: PoStatus; total: number; created_at: string; expected_by: string | null; overdue: boolean; reminders: number; mine: boolean };

export async function listPurchaseOrders(
  query: Query,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  filters: { status: PoStatus | "open" | "all"; offset: number; limit: number },
): Promise<{ orders: PoSummary[]; total: number; next_offset: number | null }> {
  const statuses = filters.status === "all" ? [...PO_STATUSES] : filters.status === "open" ? [...OPEN_PO] : [filters.status];
  const rows = await query(
    `SELECT o.po_id, s.name AS supplier, o.status, o.created_at, o.expected_by, o.reminders, o.created_by,
            (o.status = 'sent' AND o.expected_by < current_date) AS overdue,
            (SELECT coalesce(sum(l.quantity * l.unit_cost), 0)::float8 FROM purchase_order_lines l WHERE l.org_id = o.org_id AND l.po_id = o.po_id) AS total,
            count(*) OVER ()::int AS matching
       FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
      WHERE o.org_id = $1 AND o.status = ANY ($2::text[])
      ORDER BY o.po_id DESC
      LIMIT $3 OFFSET $4`,
    [tenant.orgId, statuses, filters.limit, filters.offset],
  );
  const total = Number(rows[0]?.matching ?? 0);
  const end = filters.offset + rows.length;
  return {
    orders: rows.map((r) => ({
      po_no: poNo(Number(r.po_id)),
      supplier: String(r.supplier),
      status: String(r.status) as PoStatus,
      total: cents(Number(r.total)),
      created_at: at(r.created_at)!,
      expected_by: r.expected_by == null ? null : at(r.expected_by)!.slice(0, 10),
      overdue: r.overdue === true,
      reminders: Number(r.reminders),
      mine: r.created_by === tenant.userId,
    })),
    total,
    next_offset: end < total ? end : null,
  };
}

// ---------------------------------------------------------------------------
// Making purchase orders: one per supplier
// ---------------------------------------------------------------------------

export type Created = { po_id: number; po_no: string; supplier: string; status: PoStatus; total: number; is_new: boolean };

/**
 * Makes purchase orders for the items, ONE PER SUPPLIER (a supplier gets one order with all of its
 * products). Costs are the products' costs today. An order whose total is under the company's
 * auto_approve_below is approved at once (decided_by 'auto'); the others wait for a manager.
 *
 * `requestKey` is the draft's or the form's id. A second call with the same key finds the orders
 * the first one made and returns them (is_new false), so a retry never orders twice.
 */
export async function createPurchaseOrders(
  query: Query,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  input: { items: { product: string; quantity: number }[]; note: string; requestKey?: string; autoApproveBelow: number },
): Promise<Created[]> {
  // Same key again: hand back what it made the first time.
  if (input.requestKey) {
    const earlier = await query(
      `SELECT o.po_id, s.name AS supplier, o.status,
              (SELECT coalesce(sum(l.quantity * l.unit_cost), 0)::float8 FROM purchase_order_lines l WHERE l.org_id = o.org_id AND l.po_id = o.po_id) AS total
         FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id
        WHERE o.org_id = $1 AND o.request_key = $2 ORDER BY o.po_id`,
      [tenant.orgId, input.requestKey],
    );
    if (earlier.length > 0) {
      return earlier.map((r) => ({ po_id: Number(r.po_id), po_no: poNo(Number(r.po_id)), supplier: String(r.supplier), status: String(r.status) as PoStatus, total: cents(Number(r.total)), is_new: false }));
    }
  }

  const products = await findProducts(query, tenant.orgId, input.items.map((i) => i.product));
  // The same product named twice (once by SKU, once by name) is one line with both quantities.
  type Line = { productId: number; quantity: number; unitCost: number; supplier: string };
  const lines = new Map<number, Line>();
  for (const item of input.items) {
    const p = products.get(item.product)!;
    const line = lines.get(p.product_id);
    if (line) line.quantity += item.quantity;
    else lines.set(p.product_id, { productId: p.product_id, quantity: item.quantity, unitCost: p.unit_cost, supplier: p.supplier });
  }
  const tooMany = [...lines.values()].find((l) => l.quantity > MAX_QUANTITY);
  if (tooMany) throw new UserFacingError(`At most ${MAX_QUANTITY.toLocaleString("en-US")} of one product on an order. Nothing was ordered.`);

  // Group by supplier.
  const bySupplier = new Map<string, Line[]>();
  for (const line of lines.values()) bySupplier.set(line.supplier, [...(bySupplier.get(line.supplier) ?? []), line]);
  for (const [supplier, group] of bySupplier) {
    if (group.length > MAX_LINES) throw new UserFacingError(`At most ${MAX_LINES} products on one order (${supplier} has ${group.length}). Nothing was ordered.`);
  }

  // One number at a time for this company: two orders made at the same moment get different numbers.
  await query("SELECT pg_advisory_xact_lock(hashtext($1))", [`purchase_orders:${tenant.orgId}`]);
  const [last] = await query("SELECT coalesce(max(po_id), 1000) AS po_id FROM purchase_orders WHERE org_id = $1", [tenant.orgId]);
  let next = Number(last?.po_id ?? 1000);

  const created: Created[] = [];
  for (const [supplierName, group] of bySupplier) {
    const [supplier] = await query("SELECT supplier_id FROM suppliers WHERE org_id = $1 AND name = $2", [tenant.orgId, supplierName]);
    const total = cents(group.reduce((sum, l) => sum + l.quantity * l.unitCost, 0));
    const auto = input.autoApproveBelow > 0 && total < input.autoApproveBelow;
    next += 1;
    await query(
      `INSERT INTO purchase_orders (org_id, po_id, supplier_id, status, note, created_by, decided_by, decided_at, request_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $7::text IS NULL THEN NULL ELSE now() END, $8)`,
      [tenant.orgId, next, supplier?.supplier_id, auto ? "approved" : "awaiting_approval", input.note.slice(0, 500), tenant.userId, auto ? "auto" : null, input.requestKey ?? null],
    );
    let lineNo = 0;
    for (const line of group) {
      lineNo += 1;
      await query("INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5, $6)", [
        tenant.orgId,
        next,
        lineNo,
        line.productId,
        line.quantity,
        line.unitCost,
      ]);
    }
    created.push({ po_id: next, po_no: poNo(next), supplier: supplierName, status: auto ? "approved" : "awaiting_approval", total, is_new: true });
  }
  return created;
}

// ---------------------------------------------------------------------------
// Decisions and changes. Each returns the order as it is now, and whether THIS call changed it.
// ---------------------------------------------------------------------------

export type Change = { changed: boolean; order: PurchaseOrder };

async function change(query: Query, orgId: string, poId: number, sql: string, params: unknown[]): Promise<Change> {
  const before = await mustRead(query, orgId, poId);
  const rows = await query(sql, [orgId, poId, ...params]);
  return { changed: rows.length > 0, order: rows.length > 0 ? await mustRead(query, orgId, poId) : before };
}

/** A manager approves an order that waits. The Workflow then sends it (after checking the manager again). */
export function approve(query: Query, tenant: Pick<TenantContext, "orgId" | "userId">, poId: number): Promise<Change> {
  return change(
    query,
    tenant.orgId,
    poId,
    "UPDATE purchase_orders SET status = 'approved', decided_by = $3, decided_at = now(), reason = NULL WHERE org_id = $1 AND po_id = $2 AND status = 'awaiting_approval' RETURNING po_id",
    [tenant.userId],
  );
}

export function reject(query: Query, tenant: Pick<TenantContext, "orgId" | "userId">, poId: number, reason: string): Promise<Change> {
  return change(
    query,
    tenant.orgId,
    poId,
    "UPDATE purchase_orders SET status = 'rejected', decided_by = $3, decided_at = now(), reason = $4 WHERE org_id = $1 AND po_id = $2 AND status = 'awaiting_approval' RETURNING po_id",
    [tenant.userId, reason.slice(0, 500)],
  );
}

/** Cancels an order that is still open. The caller checks first that the user may (maker or manager). */
export function cancel(query: Query, orgId: string, poId: number, reason: string): Promise<Change> {
  return change(
    query,
    orgId,
    poId,
    "UPDATE purchase_orders SET status = 'cancelled', reason = $3 WHERE org_id = $1 AND po_id = $2 AND status IN ('awaiting_approval', 'approved', 'sent') RETURNING po_id",
    [reason.slice(0, 500)],
  );
}

/**
 * Books a delivery: what arrived goes into stock, as one 'received' movement per product, and the
 * order is received. Only an order that was SENT can be delivered. The order's row is locked
 * first, so two people confirming at once book it once; the second is told it is already received.
 * `received` gives the quantities that really arrived; a product left out arrived as ordered.
 */
export async function confirmDelivery(
  query: Query,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  poId: number,
  received: { product: string; quantity: number }[],
): Promise<Change> {
  const [locked] = await query("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_id = $2 FOR UPDATE", [tenant.orgId, poId]);
  const order = await mustRead(query, tenant.orgId, poId);
  if (!locked || order.status === "received") return { changed: false, order };
  if (order.status === "approved") {
    throw new UserFacingError(`${order.po_no} is approved but not sent to ${order.supplier} yet (that takes a few seconds). Check it again with get_purchase_order. Nothing was booked.`);
  }
  if (order.status !== "sent") throw new UserFacingError(`${order.po_no} is ${order.status.replace("_", " ")}, so no delivery can be booked for it. Nothing was booked.`);

  const named = received.length > 0 ? await findProducts(query, tenant.orgId, received.map((r) => r.product)) : new Map();
  const arrived = new Map<string, number>();
  for (const r of received) {
    const sku = named.get(r.product)!.sku;
    if (!order.lines.some((l) => l.sku === sku)) throw new UserFacingError(`${sku} is not on ${order.po_no}. Nothing was booked.`);
    arrived.set(sku, r.quantity);
  }
  for (const line of order.lines) {
    const quantity = arrived.get(line.sku) ?? line.quantity;
    await query("UPDATE purchase_order_lines SET received_quantity = $3 WHERE org_id = $1 AND po_id = $2 AND line_no = $4", [tenant.orgId, poId, quantity, line.line_no]);
    if (quantity > 0) {
      await query(
        `INSERT INTO stock_movements (org_id, product_id, kind, quantity, po_id, note, created_by)
         SELECT $1, product_id, 'received', $3, $2, $4, $5 FROM purchase_order_lines WHERE org_id = $1 AND po_id = $2 AND line_no = $6`,
        [tenant.orgId, poId, quantity, `Delivery of ${order.po_no}`, tenant.userId, line.line_no],
      );
    }
  }
  await query("UPDATE purchase_orders SET status = 'received', received_by = $3, received_at = now() WHERE org_id = $1 AND po_id = $2", [tenant.orgId, poId, tenant.userId]);
  return { changed: true, order: await mustRead(query, tenant.orgId, poId) };
}

// ---------------------------------------------------------------------------
// What the Workflow does (po-workflow.ts), as the server itself
// ---------------------------------------------------------------------------

export async function statusOf(query: Query, orgId: string, poId: number): Promise<{ status: PoStatus; decided_by: string | null; lead_time_days: number } | undefined> {
  const [row] = await query(
    "SELECT o.status, o.decided_by, s.lead_time_days FROM purchase_orders o JOIN suppliers s ON s.org_id = o.org_id AND s.supplier_id = o.supplier_id WHERE o.org_id = $1 AND o.po_id = $2",
    [orgId, poId],
  );
  return row ? { status: String(row.status) as PoStatus, decided_by: row.decided_by == null ? null : String(row.decided_by), lead_time_days: Number(row.lead_time_days) } : undefined;
}

/** approved -> sent, with the day it should arrive. False when it was not approved (any more). */
export async function markSent(query: Query, orgId: string, poId: number): Promise<boolean> {
  const rows = await query(
    `UPDATE purchase_orders o SET status = 'sent', sent_at = now(), expected_by = current_date + s.lead_time_days
       FROM suppliers s
      WHERE o.org_id = $1 AND o.po_id = $2 AND o.status = 'approved' AND s.org_id = o.org_id AND s.supplier_id = o.supplier_id
      RETURNING o.po_id`,
    [orgId, poId],
  );
  return rows.length > 0;
}

/** The approver lost the right: the order goes back to waiting for a (new) manager's approval. */
export async function needsApprovalAgain(query: Query, orgId: string, poId: number, reason: string): Promise<boolean> {
  const rows = await query(
    "UPDATE purchase_orders SET status = 'awaiting_approval', decided_by = NULL, decided_at = NULL, reason = $3 WHERE org_id = $1 AND po_id = $2 AND status = 'approved' RETURNING po_id",
    [orgId, poId, reason],
  );
  return rows.length > 0;
}

/** One more reminder, if the order is still where it was when the wait began. Returns the count. */
export async function addReminder(query: Query, orgId: string, poId: number, whileStatus: "awaiting_approval" | "sent"): Promise<number | undefined> {
  const [row] = await query(
    "UPDATE purchase_orders SET reminders = reminders + 1, last_reminder_at = now() WHERE org_id = $1 AND po_id = $2 AND status = $3 RETURNING reminders",
    [orgId, poId, whileStatus],
  );
  return row ? Number(row.reminders) : undefined;
}

export async function expire(query: Query, orgId: string, poId: number, reason: string): Promise<boolean> {
  const rows = await query("UPDATE purchase_orders SET status = 'expired', reason = $3 WHERE org_id = $1 AND po_id = $2 AND status = 'awaiting_approval' RETURNING po_id", [
    orgId,
    poId,
    reason,
  ]);
  return rows.length > 0;
}

/** The order text to send to the supplier: what a manager would email. */
export function supplierMessage(order: PurchaseOrder, company: string): string {
  const lines = order.lines.map((l) => `- ${l.quantity} ${l.unit}(s) of ${l.product} (${l.sku}) at ${l.unit_cost.toFixed(2)} ${order.currency}`);
  return [
    `To: ${order.supplier} <${order.supplier_email}>`,
    `Subject: Purchase order ${order.po_no} from ${company}`,
    "",
    `Please supply:`,
    ...lines,
    "",
    `Total: ${order.total.toFixed(2)} ${order.currency}.${order.expected_by ? ` We expect delivery by ${order.expected_by}.` : ""}`,
    `Please quote ${order.po_no} on the delivery note.`,
  ].join("\n");
}
