/**
 * Sales reports (step 13): the SQL and the sums that the tools, the tasks and the Workflow share.
 *
 * Money is added up in whole cents, so there are no rounding errors.
 */
import type { Query } from "./db";
import type { Period, Report, ReportRow, ReportStatus } from "./report-types";
import type { TenantContext, TenantEnvelope } from "./tenant";

export type { Period, Report, ReportRow, ReportStatus };

/** How many orders one Workflow step reads. */
export const ORDERS_PER_PAGE = 200;
const TOP = 10;

/** What the Workflow run is given. Its instance id is the report id. */
export type ReportParams = { tenant: TenantEnvelope; period: Period; /** Ask the user first. */ confirm: boolean };

/** A report, and what only a task needs to know about it. */
export type FoundReport = { row: ReportRow; isMine: boolean; createdAt: string; updatedAt: string };

/** The months of a period, in order. */
export function monthsOf({ from, to }: Period): string[] {
  const months: string[] = [];
  let [year = 0, month = 1] = from.split("-").map(Number);
  for (let name = from; name <= to; name = `${year}-${String(month).padStart(2, "0")}`) {
    months.push(name);
    if (++month > 12) [year, month] = [year + 1, 1];
  }
  return months;
}

/** SQL: the order is in the months $2 to $3. */
const IN_PERIOD = "order_date >= to_date($2::text, 'YYYY-MM') AND order_date < to_date($3::text, 'YYYY-MM') + interval '1 month'";

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

/**
 * Records a new report, unless this user started one for the same months a moment ago and it is
 * still being made. Returns undefined when the company has no orders in those months.
 */
export async function startReport(
  query: Query,
  { orgId, userId }: TenantEnvelope,
  { from, to }: Period,
  confirm: boolean,
): Promise<{ reportId: string; isNew: boolean } | undefined> {
  // Two calls at the same moment: the second waits here, then finds the first.
  await query("SELECT pg_advisory_xact_lock(hashtext('report:' || $1 || ':' || $2))", [orgId, userId]);
  const [before] = await query(
    `SELECT report_id::text AS id FROM reports
      WHERE org_id = $1 AND user_id = $2 AND first_month = to_date($3::text, 'YYYY-MM') AND last_month = to_date($4::text, 'YYYY-MM')
        AND status IN ('confirming', 'running') AND created_at > now() - interval '15 minutes'
      ORDER BY created_at DESC LIMIT 1`,
    [orgId, userId, from, to],
  );
  if (before) return { reportId: String(before.id), isNew: false };
  const [orders] = await query(`SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND ${IN_PERIOD}`, [orgId, from, to]);
  const expected = Number(orders?.n ?? 0);
  if (expected === 0) return undefined;
  const reportId = crypto.randomUUID();
  await query(
    `INSERT INTO reports (org_id, report_id, user_id, first_month, last_month, orders_expected, status, step)
     VALUES ($1, $2::uuid, $3, to_date($4::text, 'YYYY-MM'), to_date($5::text, 'YYYY-MM'), $6, $7, $8)`,
    [orgId, reportId, userId, from, to, expected, confirm ? "confirming" : "running", confirm ? "Waiting for the user to confirm" : "Waiting to start"],
  );
  return { reportId, isNew: true };
}

/**
 * One report that this person may see: their own, any in the company for an admin, and a published
 * one for everybody in the company. Without an id: their own newest, or else the newest they may see.
 */
export async function readReport(query: Query, tenant: TenantContext, reportId?: string): Promise<FoundReport | undefined> {
  const [row] = await query(
    `SELECT report_id::text AS report_id, to_char(first_month, 'YYYY-MM') AS first_month, to_char(last_month, 'YYYY-MM') AS last_month,
            status, step, reason, report, orders_expected, orders_read, user_id = $3 AS is_mine,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
            to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
       FROM reports
      WHERE org_id = $1 AND ($2::uuid IS NULL OR report_id = $2::uuid)
        AND (user_id = $3 OR $4::boolean OR status = 'published')
      ORDER BY (user_id = $3) DESC, created_at DESC LIMIT 1`,
    [tenant.orgId, reportId ?? null, tenant.userId, tenant.role === "admin"],
  );
  if (!row) return undefined;
  return {
    isMine: row.is_mine === true,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    row: {
      report_id: String(row.report_id),
      from: String(row.first_month),
      to: String(row.last_month),
      status: row.status as ReportStatus,
      step: String(row.step),
      orders_expected: Number(row.orders_expected),
      orders_read: Number(row.orders_read),
      ...(row.reason ? { reason: String(row.reason) } : {}),
      ...(row.report ? { report: row.report as Report } : {}),
    },
  };
}

/** Stops a report of the caller's own that is not ready yet. False when there is nothing to stop. */
export async function cancelReport(query: Query, { orgId, userId }: TenantEnvelope, reportId: string): Promise<boolean> {
  const rows = await query(
    `UPDATE reports SET status = 'cancelled', step = 'Stopped', reason = 'The user stopped it.', updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid AND user_id = $3 AND status IN ('confirming', 'running') RETURNING 1 AS ok`,
    [orgId, reportId, userId],
  );
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// The Workflow's steps. Each may run twice, so each write says which status it starts from.
// ---------------------------------------------------------------------------

/** The user said yes: the run may go on. False when the report has ended. A second time changes nothing. */
export async function confirmReport(query: Query, { orgId, userId }: TenantEnvelope, reportId: string): Promise<boolean> {
  const rows = await query(
    `UPDATE reports SET status = 'running', step = 'Waiting to start', updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid AND user_id = $3 AND status IN ('confirming', 'running') RETURNING 1 AS ok`,
    [orgId, reportId, userId],
  );
  return rows.length > 0;
}

/** Writes which step the run is at, and how many orders it has read. False when this run has no such report, or it has ended. */
export async function setStep(query: Query, { orgId, userId }: TenantEnvelope, reportId: string, text: string, ordersRead = 0): Promise<boolean> {
  const rows = await query(
    "UPDATE reports SET step = $4, orders_read = $5, updated_at = now() WHERE org_id = $1 AND report_id = $2::uuid AND user_id = $3 AND status = 'running' RETURNING 1 AS ok",
    [orgId, reportId, userId, text, ordersRead],
  );
  return rows.length > 0;
}

/** The newest order there is now. The report reads up to this one, so orders added later do not change it halfway. */
export async function newestOrder(query: Query, orgId: string): Promise<string> {
  const [row] = await query("SELECT coalesce(max(order_id), 0)::text AS id FROM orders WHERE org_id = $1", [orgId]);
  return String(row?.id ?? "0");
}

/** The sums of some orders: a page of them, or all. Keyed by id, because two customers may have the same name. */
export type Sums = {
  orders: number;
  months: Record<string, { orders: number; cents: number }>;
  products: Record<string, { name: string; cents: number; quantity: number }>;
  customers: Record<string, { name: string; cents: number; orders: number }>;
};
/** `next` is the last order read, or null when there are no more. */
export type Page = { sums: Sums; next: string | null };

const noSums = (): Sums => ({ orders: 0, months: {}, products: {}, customers: {} });

/** Reads one page of a period's orders, starting after the order `after`, and adds them up. */
export async function readPage(query: Query, orgId: string, { from, to }: Period, after: string, upTo: string, limit = ORDERS_PER_PAGE): Promise<Page> {
  const rows = await query(
    `
WITH page AS (
  SELECT order_id, customer_id, order_date FROM orders
   WHERE org_id = $1 AND ${IN_PERIOD}
     AND order_id > $4::bigint AND order_id <= $5::bigint
   ORDER BY order_id LIMIT $6::int)
SELECT page.order_id::text AS order_id, to_char(page.order_date, 'YYYY-MM') AS month,
       cu.customer_id::text AS customer_id, cu.name AS customer,
       p.product_id::text AS product_id, p.name AS product, i.quantity,
       round(i.quantity * i.unit_price * 100)::bigint::text AS cents
  FROM page
  JOIN customers cu  ON cu.org_id = $1 AND cu.customer_id = page.customer_id
  JOIN order_items i ON i.org_id = $1 AND i.order_id = page.order_id
  JOIN products p    ON p.org_id = $1 AND p.product_id = i.product_id
 ORDER BY page.order_id, i.line_no`,
    [orgId, from, to, after, upTo, limit],
  );
  const sums = noSums();
  let last: string | null = null;
  for (const row of rows) {
    const cents = Number(row.cents);
    const quantity = Number(row.quantity);
    const isNewOrder = String(row.order_id) !== last;
    last = String(row.order_id);
    const month = (sums.months[String(row.month)] ??= { orders: 0, cents: 0 });
    const product = (sums.products[String(row.product_id)] ??= { name: String(row.product), cents: 0, quantity: 0 });
    const customer = (sums.customers[String(row.customer_id)] ??= { name: String(row.customer), cents: 0, orders: 0 });
    month.cents += cents;
    product.cents += cents;
    product.quantity += quantity;
    customer.cents += cents;
    if (isNewOrder) {
      sums.orders += 1;
      month.orders += 1;
      customer.orders += 1;
    }
  }
  return { sums, next: sums.orders < limit ? null : last };
}

/** Adds the pages together and makes the report. */
export function makeReport(period: Period, pages: Sums[]): Report {
  const all = noSums();
  for (const page of pages) {
    all.orders += page.orders;
    for (const [key, m] of Object.entries(page.months)) {
      const sum = (all.months[key] ??= { orders: 0, cents: 0 });
      sum.orders += m.orders;
      sum.cents += m.cents;
    }
    for (const [key, p] of Object.entries(page.products)) {
      const sum = (all.products[key] ??= { name: p.name, cents: 0, quantity: 0 });
      sum.cents += p.cents;
      sum.quantity += p.quantity;
    }
    for (const [key, c] of Object.entries(page.customers)) {
      const sum = (all.customers[key] ??= { name: c.name, cents: 0, orders: 0 });
      sum.cents += c.cents;
      sum.orders += c.orders;
    }
  }
  const cents = Object.values(all.months).reduce((sum, m) => sum + m.cents, 0);
  const best = <T extends { name: string; cents: number }>(list: Record<string, T>) =>
    Object.values(list)
      .sort((a, b) => b.cents - a.cents || a.name.localeCompare(b.name))
      .slice(0, TOP);
  return {
    ...period,
    orders: all.orders,
    revenue: cents / 100,
    average_order_value: all.orders === 0 ? 0 : Math.round(cents / all.orders) / 100,
    months: monthsOf(period).map((month) => {
      const m = all.months[month];
      return { month, orders: m?.orders ?? 0, revenue: (m?.cents ?? 0) / 100 };
    }),
    top_products: best(all.products).map((p) => ({ name: p.name, revenue: p.cents / 100, quantity: p.quantity })),
    top_customers: best(all.customers).map((c) => ({ name: c.name, revenue: c.cents / 100, orders: c.orders })),
  };
}

/** Saves the finished report. A second time changes nothing, because it is no longer running. False when the report had ended. */
export async function saveReport(query: Query, { orgId, userId }: TenantEnvelope, reportId: string, report: Report): Promise<boolean> {
  await query(
    `UPDATE reports SET status = 'waiting', step = 'Waiting for an admin to approve it', report = $4::text::jsonb, orders_read = $5, updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid AND user_id = $3 AND status = 'running'`,
    [orgId, reportId, userId, JSON.stringify(report), report.orders],
  );
  const ready = await query("SELECT 1 AS ok FROM reports WHERE org_id = $1 AND report_id = $2::uuid AND user_id = $3 AND status IN ('waiting', 'published')", [orgId, reportId, userId]);
  return ready.length > 0;
}

/** Publishes a report that waits. A second time changes nothing. */
export async function publishReport(query: Query, orgId: string, reportId: string, approverId: string): Promise<void> {
  await query(
    `UPDATE reports SET status = 'published', step = 'Done', approved_by = $3, published_at = now(), updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid AND status = 'waiting'`,
    [orgId, reportId, approverId],
  );
}

export type Ending = "refused" | "expired" | "failed" | "cancelled";
/** Ends a run that did not work out. A report that already ended stays as it is. */
export async function endReport(query: Query, { orgId, userId }: TenantEnvelope, reportId: string, status: Ending, reason: string): Promise<void> {
  await query(
    `UPDATE reports SET status = $4, step = 'Stopped', reason = $5, updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid AND user_id = $3 AND status IN ('confirming', 'running', 'waiting')`,
    [orgId, reportId, userId, status, reason],
  );
}
