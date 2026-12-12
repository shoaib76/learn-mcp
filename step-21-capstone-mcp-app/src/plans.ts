/**
 * Plans and what each call costs (extra C). The plans themselves live in Neon (the plans table,
 * migration 0003); this file holds only the rules that are the same for everyone.
 *
 * Why these limits (BILLING.md has the sums): a tool call costs us a Worker request, one or two
 * Neon queries through Hyperdrive and a Durable Object request. Every tool call counts 1.
 */
import { z } from "zod";

export const PLAN_IDS = ["free", "team", "business"] as const;
export type PlanId = (typeof PLAN_IDS)[number];
export const PAID_PLANS = ["team", "business"] as const;
export type PaidPlan = (typeof PAID_PLANS)[number];

/** A plan as the server uses it. */
export const planShape = z.object({
  id: z.enum(PLAN_IDS),
  name: z.string(),
  price_usd: z.number(),
  monthly_calls: z.number().int(),
});
export type Plan = z.infer<typeof planShape>;

/** What every company starts on, and falls back to when a subscription ends. */
export const FREE_PLAN: Plan = { id: "free", name: "Free", price_usd: 0, monthly_calls: 300 };

/** Tools that cost nothing, so a company at its limit can still see its plan and upgrade. */
export const FREE_TOOLS = new Set(["get_my_plan", "upgrade_plan", "list_my_companies"]);

/** The calendar month a call counts in, in UTC: "2026-12". */
export const monthOf = (at = new Date()): string => at.toISOString().slice(0, 7);

/** The first moment of the next month, when the count starts again. */
export function resetsAt(month: string): string {
  const [year, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, m, 1)).toISOString();
}

/** "120 of your 300 calls this month (40%)". */
export function shareText(cost: number, plan: Pick<Plan, "monthly_calls" | "name">): string {
  return `${cost} of the ${plan.monthly_calls.toLocaleString("en-US")} calls in your ${plan.name} plan this month (${Math.round((cost / plan.monthly_calls) * 100)}%)`;
}

/** What get_my_plan returns (also the plan screen's data, so it lives in this Worker-free file). */
export const myPlanShape = z.object({
  plan: planShape,
  status: z.string().describe("Stripe's word for the subscription: active, past_due, canceled... 'none' = never paid"),
  month: z.string(),
  used: z.number().describe("Calls counted this month"),
  limit: z.number(),
  resets_at: z.string(),
  plans: z.array(planShape).describe("Every plan, cheapest first. Empty where upgrades are not shown."),
  can_upgrade: z.boolean().describe("true when the caller is an owner or admin, a higher plan exists and upgrades are shown"),
});
export type MyPlan = z.infer<typeof myPlanShape>;
