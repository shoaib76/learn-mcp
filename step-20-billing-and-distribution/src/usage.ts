/**
 * CompanyUsage (step 20): one Durable Object per COMPANY, named org:<orgId>, that counts the
 * company's tool calls this month and knows its limit.
 *
 * Why a Durable Object: twenty calls can arrive at the same moment. Cloudflare sends all of them
 * to this one object, which runs one at a time, and `spend` reads and writes the count with no
 * `await` in between. So the twentieth call sees the nineteen before it, and the limit can never
 * be passed by calling fast. (A count in Workers KV could be a minute out of date; one in Neon
 * would need a lock on every call.)
 *
 * The plan itself lives in Neon. This object keeps a copy for a few minutes, and the Stripe
 * webhook replaces that copy the moment a plan changes.
 */
import { DurableObject, exports } from "cloudflare:workers";
import { readPlan } from "./billing";
import { monthOf, type Plan } from "./plans";
import { databaseFor } from "./tenant-router";
import { tenantObjectName, type TenantContext } from "./tenant";

/** How long the copy of the plan is trusted before it is read from Neon again. */
export const PLAN_COPY_MS = 5 * 60 * 1000;

export type Spend =
  | { ok: true; used: number; limit: number; plan: Plan }
  | { ok: false; used: number; limit: number; plan: Plan }
  | { needPlan: true };

export type Usage = { month: string; used: number; plan: Plan | null };

type PlanCopy = { plan: Plan; at: number };

/** The company's object. The name comes from the verified company only. */
export function usageOf(tenant: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<CompanyUsage> {
  return exports.CompanyUsage.getByName(tenantObjectName(tenant, "company"));
}

export class CompanyUsage extends DurableObject<Env> {
  /**
   * Counts `cost` calls in `month`, if the company has that many left. A refused call is not
   * counted. With no fresh copy of the plan, it counts nothing and asks for the plan first.
   */
  async spend(month: string, cost: number, fresh?: Plan): Promise<Spend> {
    if (fresh) this.ctx.storage.kv.put("plan", { plan: fresh, at: Date.now() } satisfies PlanCopy);
    const copy = this.ctx.storage.kv.get<PlanCopy>("plan");
    if (!copy || copy.at + PLAN_COPY_MS < Date.now()) return { needPlan: true };
    const used = this.ctx.storage.kv.get<number>(`used:${month}`) ?? 0;
    const limit = copy.plan.monthly_calls;
    if (used + cost > limit) return { ok: false, used, limit, plan: copy.plan };
    // No `await` between the read above and this write: no other call can slip in between.
    this.ctx.storage.kv.put(`used:${month}`, used + cost);
    return { ok: true, used: used + cost, limit, plan: copy.plan };
  }

  /** Gives back calls counted for work that then did not start (a report with no orders, say). */
  async refund(month: string, cost: number): Promise<void> {
    const used = this.ctx.storage.kv.get<number>(`used:${month}`) ?? 0;
    this.ctx.storage.kv.put(`used:${month}`, Math.max(0, used - cost));
  }

  /** The Stripe webhook calls this right after it changed the plan in Neon. */
  async setPlan(plan: Plan): Promise<void> {
    this.ctx.storage.kv.put("plan", { plan, at: Date.now() } satisfies PlanCopy);
  }

  async usage(month: string): Promise<Usage> {
    return { month, used: this.ctx.storage.kv.get<number>(`used:${month}`) ?? 0, plan: this.ctx.storage.kv.get<PlanCopy>("plan")?.plan ?? null };
  }
}

/** Counts `cost` calls for the caller's company, reading the plan from Neon when the copy is old. */
export async function spendCalls(tenant: TenantContext, cost: number, month = monthOf()): Promise<Exclude<Spend, { needPlan: true }>> {
  const usage = usageOf(tenant);
  const first = await usage.spend(month, cost);
  if (!("needPlan" in first)) return first;
  const plan = await databaseFor(tenant).run((query) => readPlan(query, tenant.orgId), { readOnly: true });
  const second = await usage.spend(month, cost, plan);
  if ("needPlan" in second) throw new Error("The usage counter did not take the plan");
  return second;
}

/** Gives back `cost` calls counted this month for work that did not start. */
export async function refundCalls(tenant: TenantContext, cost: number, month = monthOf()): Promise<void> {
  await usageOf(tenant).refund(month, cost);
}

/** This month's count for the caller's company, without counting anything. */
export async function readUsage(tenant: TenantContext, month = monthOf()): Promise<number> {
  return (await usageOf(tenant).usage(month)).used;
}
