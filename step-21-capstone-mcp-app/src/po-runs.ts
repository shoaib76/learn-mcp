/**
 * Starting and waking a purchase order's Workflow run (po-workflow.ts).
 *
 * The run's id comes from the tenant helper (org-<orgId>-po-<number>), so one order has one run.
 * Waking is only a nudge: the run reads the truth from Neon. If the run is missing (its start
 * failed, say), waking starts it again, so an order can never be stuck without one.
 */
import { env } from "cloudflare:workers";
import { UPDATE_EVENT, type PoRunParams } from "./po-workflow";
import { span } from "./telemetry";
import { tenantRunId, type TenantContext } from "./tenant";

const runId = (orgId: string, poId: number) => tenantRunId({ orgId }, "po", poId);

/** Starts the run for a new order. `makerId` is the person who made the order. False if it could not start. */
export async function startRun(tenant: TenantContext, poId: number, makerId = tenant.userId): Promise<boolean> {
  const id = runId(tenant.orgId, poId);
  try {
    await span("workflow.create", { "workflow.name": "purchase-orders", "org.id": tenant.orgId }, () =>
      env.PURCHASE_ORDERS.create({ id, params: { tenant: { orgId: tenant.orgId, userId: makerId, requestId: tenant.requestId }, poId } satisfies PoRunParams }),
    );
    return true;
  } catch (error) {
    // A run with this id exists already: that is the one we want.
    if (String(error).includes("already")) return true;
    console.error(JSON.stringify({ event: "po_run_start_error", requestId: tenant.requestId, orgId: tenant.orgId, runId: id }));
    return false;
  }
}

/** Tells the order's run to look at the order again (after a decision, a cancel or a delivery). */
export async function wakeRun(tenant: TenantContext, poId: number, makerId: string): Promise<void> {
  const id = runId(tenant.orgId, poId);
  try {
    await (await env.PURCHASE_ORDERS.get(id)).sendEvent({ type: UPDATE_EVENT, payload: {} });
  } catch (error) {
    if (String(error).includes("not_found")) {
      await startRun(tenant, poId, makerId);
      return;
    }
    // A run that has already ended does not need waking. Anything else is only logged: Neon has the truth.
    console.error(JSON.stringify({ event: "po_run_wake_error", requestId: tenant.requestId, orgId: tenant.orgId, runId: id }));
  }
}
