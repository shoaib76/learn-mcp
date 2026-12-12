/**
 * The company's plan in Neon (step 20). Every function runs inside a transaction that
 * databaseFor(tenant).run() opened for ONE company, so row-level security keeps it to that company.
 */
import type { Query } from "./db";
import { FREE_PLAN, PLAN_IDS, type PaidPlan, type Plan, type PlanId } from "./plans";
import type { TenantContext } from "./tenant";

const PLAN_COLUMNS = "p.id, p.name, p.price_usd::float AS price_usd, p.monthly_calls, p.reports, p.imports";

function toPlan(row: Record<string, unknown> | undefined): Plan {
  if (!row || !PLAN_IDS.includes(row.id as PlanId)) return FREE_PLAN;
  return {
    id: row.id as PlanId,
    name: String(row.name),
    price_usd: Number(row.price_usd),
    monthly_calls: Number(row.monthly_calls),
    reports: row.reports === true,
    imports: row.imports === true,
  };
}

/** The company's current plan. A company that never paid has no row, and is on Free. */
export async function readPlan(query: Query, orgId: string): Promise<Plan> {
  const [row] = await query(
    `SELECT ${PLAN_COLUMNS} FROM company_billing b JOIN plans p ON p.id = b.plan_id WHERE b.org_id = $1`,
    [orgId],
  );
  if (row) return toPlan(row);
  const [free] = await query(`SELECT ${PLAN_COLUMNS} FROM plans p WHERE p.id = 'free'`, []);
  return toPlan(free);
}

export type Billing = { plan: Plan; status: string; subscribed: boolean };

export async function readBilling(query: Query, orgId: string): Promise<Billing> {
  const plan = await readPlan(query, orgId);
  const [row] = await query("SELECT status, stripe_subscription_id FROM company_billing WHERE org_id = $1", [orgId]);
  return { plan, status: String(row?.status ?? "none"), subscribed: typeof row?.stripe_subscription_id === "string" };
}

/** All plans, cheapest first, for get_my_plan. */
export async function listPlans(query: Query): Promise<Plan[]> {
  return (await query(`SELECT ${PLAN_COLUMNS} FROM plans p ORDER BY p.sort`, [])).map(toPlan);
}

/** The Stripe lookup key of a paid plan, from Neon (scripts/stripe-setup.ts makes the Price). */
export async function lookupKeyOf(query: Query, plan: PaidPlan): Promise<string> {
  const [row] = await query("SELECT stripe_lookup_key FROM plans WHERE id = $1", [plan]);
  if (typeof row?.stripe_lookup_key !== "string") throw new Error(`The ${plan} plan has no Stripe price`);
  return row.stripe_lookup_key;
}

/** Whether the company's plan includes a background job right now (checked again while it runs). */
export async function planIncludes(query: Query, orgId: string, feature: "reports" | "imports"): Promise<boolean> {
  return (await readPlan(query, orgId))[feature];
}

/** Records a Checkout the server started, against the caller's company. The webhook finds it here. */
export async function recordCheckout(query: Query, tenant: Pick<TenantContext, "orgId" | "userId">, sessionId: string, plan: PaidPlan): Promise<void> {
  await query("INSERT INTO checkout_sessions (session_id, org_id, plan_id, created_by) VALUES ($1, $2, $3, $4)", [sessionId, tenant.orgId, plan, tenant.userId]);
}

/** The plan recorded for a Checkout of THIS company (never Stripe's metadata). */
export async function checkoutPlan(query: Query, orgId: string, sessionId: string): Promise<PlanId | undefined> {
  const [row] = await query("SELECT plan_id FROM checkout_sessions WHERE org_id = $1 AND session_id = $2", [orgId, sessionId]);
  return row ? (row.plan_id as PlanId) : undefined;
}

/** The plan whose Stripe Price has this lookup key, if any. */
export async function planForLookupKey(query: Query, key: string): Promise<PlanId | undefined> {
  const [row] = await query("SELECT id FROM plans WHERE stripe_lookup_key = $1", [key]);
  return row ? (row.id as PlanId) : undefined;
}

/** One change Stripe told us about, already checked and turned into our words. */
export type StripeChange = {
  eventId: string;
  type: string;
  /** When Stripe made the event. */
  createdAt: Date;
  plan: PlanId;
  status: string;
  customerId?: string;
  subscriptionId?: string;
  /** For checkout.session.completed: marks the recorded session done. */
  sessionId?: string;
};

export type Applied = "applied" | "duplicate" | "ignored_old";

/**
 * Applies one Stripe event to the company, once:
 *   - the same event again (Stripe retries)          -> "duplicate", nothing changes
 *   - an event OLDER than the change already applied -> "ignored_old", nothing changes
 *   - anything else                                  -> "applied"
 * The company's billing row is locked first, so two events for one company apply one at a time.
 */
export async function applyStripeChange(query: Query, orgId: string, change: StripeChange): Promise<Applied> {
  await query("INSERT INTO company_billing (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING", [orgId]);
  const [current] = await query("SELECT stripe_event_at FROM company_billing WHERE org_id = $1 FOR UPDATE", [orgId]);
  const last = current?.stripe_event_at ? new Date(String(current.stripe_event_at)) : undefined;
  const outcome: Exclude<Applied, "duplicate"> = last && change.createdAt < last ? "ignored_old" : "applied";

  const recorded = await query(
    "INSERT INTO stripe_events (event_id, org_id, type, created_at, outcome) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (org_id, event_id) DO NOTHING RETURNING event_id",
    [change.eventId, orgId, change.type, change.createdAt.toISOString(), outcome],
  );
  if (recorded.length === 0) return "duplicate";
  if (outcome === "ignored_old") return outcome;

  await query(
    `UPDATE company_billing SET plan_id = $2, status = $3,
       stripe_customer_id = COALESCE($4, stripe_customer_id),
       stripe_subscription_id = COALESCE($5, stripe_subscription_id),
       stripe_event_at = $6, updated_at = now()
     WHERE org_id = $1`,
    [orgId, change.plan, change.status, change.customerId ?? null, change.subscriptionId ?? null, change.createdAt.toISOString()],
  );
  if (change.sessionId) await query("UPDATE checkout_sessions SET completed_at = now() WHERE org_id = $1 AND session_id = $2", [orgId, change.sessionId]);
  return "applied";
}
