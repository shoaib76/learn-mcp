/**
 * Sales reports (step 13): the SQL and the sums that the tools and the Workflow share.
 *
 * Money is added up in whole cents, so there are no rounding errors.
 */
import type { Query } from "./db";
import type { TenantContext, TenantEnvelope } from "./tenant";

/** How many orders one Workflow step reads. */
export const ORDERS_PER_PAGE = 200;
const TOP = 10;

export type ReportStatus = "running" | "waiting" | "published" | "refused" | "expired" | "failed";
/** What the Workflow run is given. Its instance id is the report id. */
export type ReportParams = { tenant: TenantEnvelope; year: number };

export type Report = {
  year: number;
  orders: number;
  revenue: number;
  average_order_value: number;
  /** All twelve months. */
  months: { month: string; orders: number; revenue: number }[];
  top_products: { name: string; revenue: number; quantity: number }[];
  top_customers: { name: string; revenue: number; orders: number }[];
};

export type ReportRow = { report_id: string; year: number; status: ReportStatus; step: string; reason?: string; report?: Report };

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

/**
 * Records a new report, unless this user started one for the same year a moment ago and it is
 * still being made. Returns undefined when the company has no orders in that year.
 */
export async function startReport(query: Query, { orgId, userId }: TenantEnvelope, year: number): Promise<{ reportId: string; isNew: boolean } | undefined> {
  // Two calls at the same moment: the second waits here, then finds the first.
  await query("SELECT pg_advisory_xact_lock(hashtext('report:' || $1 || ':' || $2))", [orgId, userId]);
  const [before] = await query(
    `SELECT report_id::text AS id FROM reports
      WHERE org_id = $1 AND user_id = $2 AND year = $3 AND status = 'running' AND created_at > now() - interval '15 minutes'
      ORDER BY created_at DESC LIMIT 1`,
    [orgId, userId, year],
  );
  if (before) return { reportId: String(before.id), isNew: false };
  const orders = await query(
    "SELECT 1 AS ok FROM orders WHERE org_id = $1 AND order_date >= make_date($2::int, 1, 1) AND order_date < make_date($2::int + 1, 1, 1) LIMIT 1",
    [orgId, year],
  );
  if (orders.length === 0) return undefined;
  const reportId = crypto.randomUUID();
  await query("INSERT INTO reports (org_id, report_id, user_id, year) VALUES ($1, $2::uuid, $3, $4)", [orgId, reportId, userId, year]);
  return { reportId, isNew: true };
}

/**
 * One report that this person may see: their own, any in the company for an admin, and a published
 * one for everybody in the company. Without an id: their own newest, or else the newest they may see.
 */
export async function readReport(query: Query, tenant: TenantContext, reportId?: string): Promise<ReportRow | undefined> {
  const [row] = await query(
    `SELECT report_id::text AS report_id, year, status, step, reason, report FROM reports
      WHERE org_id = $1 AND ($2::uuid IS NULL OR report_id = $2::uuid)
        AND (user_id = $3 OR $4::boolean OR status = 'published')
      ORDER BY (user_id = $3) DESC, created_at DESC LIMIT 1`,
    [tenant.orgId, reportId ?? null, tenant.userId, tenant.role === "admin"],
  );
  if (!row) return undefined;
  return {
    report_id: String(row.report_id),
    year: Number(row.year),
    status: row.status as ReportStatus,
    step: String(row.step),
    ...(row.reason ? { reason: String(row.reason) } : {}),
    ...(row.report ? { report: row.report as Report } : {}),
  };
}

// ---------------------------------------------------------------------------
// The Workflow's steps. Each may run twice, so each write says which status it starts from.
// ---------------------------------------------------------------------------

/** Writes which step the run is at. False when this run has no such report, or it has ended. */
export async function setStep(query: Query, { orgId, userId }: TenantEnvelope, reportId: string, text: string): Promise<boolean> {
  const rows = await query(
    "UPDATE reports SET step = $4, updated_at = now() WHERE org_id = $1 AND report_id = $2::uuid AND user_id = $3 AND status = 'running' RETURNING 1 AS ok",
    [orgId, reportId, userId, text],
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

/** Reads one page of a year's orders, starting after the order `after`, and adds them up. */
export async function readPage(query: Query, orgId: string, year: number, after: string, upTo: string, limit = ORDERS_PER_PAGE): Promise<Page> {
  const rows = await query(
    `
WITH page AS (
  SELECT order_id, customer_id, order_date FROM orders
   WHERE org_id = $1 AND order_date >= make_date($2::int, 1, 1) AND order_date < make_date($2::int + 1, 1, 1)
     AND order_id > $3::bigint AND order_id <= $4::bigint
   ORDER BY order_id LIMIT $5::int)
SELECT page.order_id::text AS order_id, extract(month FROM page.order_date)::int AS month,
       cu.customer_id::text AS customer_id, cu.name AS customer,
       p.product_id::text AS product_id, p.name AS product, i.quantity,
       round(i.quantity * i.unit_price * 100)::bigint::text AS cents
  FROM page
  JOIN customers cu  ON cu.org_id = $1 AND cu.customer_id = page.customer_id
  JOIN order_items i ON i.org_id = $1 AND i.order_id = page.order_id
  JOIN products p    ON p.org_id = $1 AND p.product_id = i.product_id
 ORDER BY page.order_id, i.line_no`,
    [orgId, year, after, upTo, limit],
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
export function makeReport(year: number, pages: Sums[]): Report {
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
    year,
    orders: all.orders,
    revenue: cents / 100,
    average_order_value: all.orders === 0 ? 0 : Math.round(cents / all.orders) / 100,
    months: Array.from({ length: 12 }, (_, i) => {
      const m = all.months[String(i + 1)];
      return { month: `${year}-${String(i + 1).padStart(2, "0")}`, orders: m?.orders ?? 0, revenue: (m?.cents ?? 0) / 100 };
    }),
    top_products: best(all.products).map((p) => ({ name: p.name, revenue: p.cents / 100, quantity: p.quantity })),
    top_customers: best(all.customers).map((c) => ({ name: c.name, revenue: c.cents / 100, orders: c.orders })),
  };
}

/** Saves the finished report. A second time changes nothing, because it is no longer running. */
export async function saveReport(query: Query, { orgId, userId }: TenantEnvelope, reportId: string, report: Report): Promise<void> {
  await query(
    `UPDATE reports SET status = 'waiting', step = 'Waiting for an admin to approve it', report = $4::text::jsonb, updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid AND user_id = $3 AND status = 'running'`,
    [orgId, reportId, userId, JSON.stringify(report)],
  );
}

/** Publishes a report that waits. A second time changes nothing. */
export async function publishReport(query: Query, orgId: string, reportId: string, approverId: string): Promise<void> {
  await query(
    `UPDATE reports SET status = 'published', step = 'Done', approved_by = $3, published_at = now(), updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid AND status = 'waiting'`,
    [orgId, reportId, approverId],
  );
}

/** Ends a run that did not work out. A report that already ended stays as it is. */
export async function endReport(query: Query, { orgId, userId }: TenantEnvelope, reportId: string, status: "refused" | "expired" | "failed", reason: string): Promise<void> {
  await query(
    `UPDATE reports SET status = $4, step = 'Stopped', reason = $5, updated_at = now()
      WHERE org_id = $1 AND report_id = $2::uuid AND user_id = $3 AND status IN ('running', 'waiting')`,
    [orgId, reportId, userId, status, reason],
  );
}
