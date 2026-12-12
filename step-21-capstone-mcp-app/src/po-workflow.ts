/**
 * The purchase-order Workflow (extra A, the way step 13 taught Workflows): one run per purchase
 * order, from "waiting for a manager" to "delivered".
 *
 *   wait for a decision (a day at a time, a reminder each day, up to 3) -> expired if nobody decides
 *     -> approved: check the people AGAIN, then send it to the supplier
 *     -> wait for the delivery (the supplier's lead time + 1 day, then a reminder each day, up to 5)
 *
 * Neon is the source of truth, not the run. The tools write every decision to Neon first
 * (approve, reject, cancel, confirm_delivery), then send the run a "po-update" event, which only
 * WAKES it. The run then reads the order's status from Neon and acts on that. So a lost or forged
 * event changes nothing, and a delivery booked while the run is gone is still booked.
 *
 * Authority at run time (AGENTS.md): sending the order to the supplier is the consequential step,
 * and it may happen days after the approval. Right before it, the run checks in D1 that the person
 * who made the order is still a member and that the manager who approved it is still a manager.
 * If the maker is gone, the order is cancelled. If the manager lost the right, the order goes back
 * to waiting for a manager. Everything else the run writes (reminders, expiry) it writes as the
 * server itself, under a service identity, and the log says so.
 *
 * While it waits the run sleeps, saved by Cloudflare, and uses no CPU.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowTimeoutDuration } from "cloudflare:workers";
import type { Query } from "./db";
import { poNo } from "./format";
import { addReminder, cancel, expire, isOpen, markSent, needsApprovalAgain, statusOf, type PoStatus } from "./purchase-orders";
import { recheckEnvelope, serviceTenant, type TenantEnvelope } from "./tenant";
import { databaseFor } from "./tenant-router";

/** The event every tool sends after it changes an order. It only wakes the run. */
export const UPDATE_EVENT = "po-update";

export type PoRunParams = { tenant: TenantEnvelope; poId: number };

/** A failed step is tried 4 more times, after 10, 20, 40 and 80 seconds. */
const RETRY = { retries: { limit: 4, delay: "10 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;
/** How long each wait for a manager lasts, and how many reminders before the order expires. */
export const DECISION_WAIT = "1 day";
export const APPROVAL_REMINDERS = 3;
/** After the expected day, a reminder each day, this many times. Then the run ends; the order stays sent. */
export const DELIVERY_REMINDERS = 5;
/** How many times an approval can be lost (the manager demoted) before the run gives up. */
const MAX_ROUNDS = 3;

export const MAKER_GONE = "Cancelled before it was sent, because the person who made it is no longer a member of this company.";
export const APPROVER_GONE = "The manager who approved it is no longer a manager here, so it was not sent. A manager must approve it again.";
export const NOBODY_DECIDED = `Nobody approved or rejected it within ${APPROVAL_REMINDERS + 1} days (${APPROVAL_REMINDERS} reminders). Make it again if it is still needed.`;

const closed = (status: PoStatus | "missing"): boolean => status === "missing" || !isOpen(status);

export class PurchaseOrderWorkflow extends WorkflowEntrypoint<Env, PoRunParams> {
  override async run(event: Readonly<WorkflowEvent<PoRunParams>>, step: WorkflowStep): Promise<{ status: string }> {
    const { tenant, poId } = event.payload;
    const name = poNo(poId);

    /** Runs `work` on the company's database as the server itself (no person behind it). */
    const asServer = async <T>(work: (query: Query) => Promise<T>): Promise<T> => {
      const service = await serviceTenant(this.env.DB, tenant, "purchase-orders");
      return databaseFor(service).run(work);
    };
    const log = (what: string, extra: Record<string, unknown> = {}) =>
      console.log(JSON.stringify({ event: "po_run", what, actor: "service:purchase-orders", requestId: tenant.requestId, orgId: tenant.orgId, po: name, ...extra }));

    const readStatus = (stepName: string) =>
      step.do(stepName, RETRY, async () => {
        const found = await asServer((query) => statusOf(query, tenant.orgId, poId));
        return found ?? { status: "missing" as const, decided_by: null, lead_time_days: 0 };
      });

    /** Waits for a "po-update" event; false when the time ran out instead. */
    const wake = async (stepName: string, timeout: WorkflowTimeoutDuration) => {
      try {
        await step.waitForEvent(stepName, { type: UPDATE_EVENT, timeout });
        return true;
      } catch {
        return false;
      }
    };

    let current = await readStatus("read the order");
    let sent = current.status === "sent";

    for (let round = 1; !sent && round <= MAX_ROUNDS; round++) {
      if (closed(current.status)) return { status: current.status };

      // ---- 1. Waiting for a manager ----
      if (current.status === "awaiting_approval") {
        for (let wait = 0; current.status === "awaiting_approval"; wait++) {
          await wake(`round ${round}: wait for a decision ${wait + 1}`, DECISION_WAIT);
          current = await readStatus(`round ${round}: read the decision ${wait + 1}`);
          if (current.status !== "awaiting_approval") break;
          if (wait === APPROVAL_REMINDERS) {
            await step.do(`round ${round}: expire`, RETRY, async () => {
              if (await asServer((query) => expire(query, tenant.orgId, poId, NOBODY_DECIDED))) log("expired");
            });
            return { status: "expired" };
          }
          await step.do(`round ${round}: approval reminder ${wait + 1}`, RETRY, async () => {
            const count = await asServer((query) => addReminder(query, tenant.orgId, poId, "awaiting_approval"));
            if (count !== undefined) log("approval_reminder", { reminders: count });
          });
        }
        if (closed(current.status)) return { status: current.status };
      }

      // ---- 2. Approved: check the people again, then send ----
      if (current.status === "approved") {
        const approver = current.decided_by;
        const outcome = await step.do(`round ${round}: send to the supplier`, RETRY, async () => {
          const maker = await recheckEnvelope(this.env.DB, tenant);
          if (!maker.ok) {
            const done = await asServer((query) => cancel(query, tenant.orgId, poId, MAKER_GONE));
            if (done.changed) log("cancelled_maker_gone");
            return "cancelled";
          }
          if (approver !== "auto") {
            const manager = approver ? await recheckEnvelope(this.env.DB, { orgId: tenant.orgId, userId: approver, requestId: tenant.requestId }) : undefined;
            if (!manager?.ok || manager.tenant.role !== "admin") {
              if (await asServer((query) => needsApprovalAgain(query, tenant.orgId, poId, APPROVER_GONE))) log("approval_lost");
              return "awaiting_approval";
            }
          }
          // The order text is in get_purchase_order (supplierMessage) for the manager to send;
          // this step records that it was sent and the day the supplier should deliver.
          if (await asServer((query) => markSent(query, tenant.orgId, poId))) log("sent");
          return "sent";
        });
        if (outcome === "cancelled") return { status: "cancelled" };
        current = await readStatus(`round ${round}: read after sending`);
        sent = current.status === "sent";
      }
    }
    if (!sent) return { status: current.status };

    // ---- 3. Waiting for the delivery ----
    for (let wait = 0; ; wait++) {
      const timeout: WorkflowTimeoutDuration = wait === 0 ? `${current.lead_time_days + 1} days` : "1 day";
      await wake(`wait for the delivery ${wait + 1}`, timeout);
      current = await readStatus(`read the delivery ${wait + 1}`);
      if (current.status !== "sent") return { status: current.status };
      if (wait === DELIVERY_REMINDERS) {
        log("overdue");
        return { status: "overdue" };
      }
      await step.do(`delivery reminder ${wait + 1}`, RETRY, async () => {
        const count = await asServer((query) => addReminder(query, tenant.orgId, poId, "sent"));
        if (count !== undefined) log("delivery_reminder", { reminders: count });
      });
    }
  }
}
