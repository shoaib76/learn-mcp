/**
 * The billing tools (step 20):
 * - get_my_plan    the company's plan, this month's use and the plans there are. Shows a screen,
 *                  with no checkout in it: paying happens only on Stripe's own page.
 * - upgrade_plan   owners and admins only. Starts a Stripe Checkout for the company and sends the
 *                  person there with a URL-mode elicitation (or a plain link, for apps without it).
 *                  The plan changes only when Stripe's webhook says the payment went through.
 *
 * Also the helpers the guard and the report tools use: the "limit reached" answer with its upgrade
 * link, and the charge for a report (with a confirmation when it uses a large share of the plan).
 */
import { inputRequired, inputResponse, CLIENT_CAPABILITIES_META_KEY, type ClientCapabilities, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { listPlans, lookupKeyOf, readBilling, readPlan, recordCheckout } from "./billing";
import { confirmerOf } from "./confirm";
import { myPlanShape, PAID_PLANS, type MyPlan, reportCost, resetsAt, shareText, monthOf, CONFIRM_SHARE, type PaidPlan, type Plan } from "./plans";
import { databaseError, errorResult } from "./results";
import { createCheckout, StripeError } from "./stripe";
import type { TenantContext } from "./tenant";
import type { TenantData } from "./tenant-router";
import { readUsage, refundCalls, spendCalls, type Spend } from "./usage";
import { showsWidget } from "./widgets";
import { writeLimit } from "./write-limit";

/**
 * Whether answers may show plans and upgrade links. A listed ChatGPT plugin may not promote
 * upgrades or link to checkout (OpenAI's guidelines, section 5.1), so a deployment for that
 * listing sets SHOW_UPGRADE_LINKS to "off": the limits stay, the links go (DISTRIBUTION.md).
 */
// String(): the type says "on" (this file's default), but a deployment may set "off".
export const upgradesShown = (): boolean => String(env.SHOW_UPGRADE_LINKS ?? "on") !== "off";

/** Whether the app can open a web page for the person (URL-mode elicitation). */
export function canOpenUrl(ctx: ServerContext): boolean {
  const abilities = (ctx.mcpReq.envelope as Record<string, ClientCapabilities | undefined> | undefined)?.[CLIENT_CAPABILITIES_META_KEY];
  return abilities?.elicitation?.url !== undefined;
}

/** The next plan up, or undefined on the top plan. */
const nextPlan = (plan: Plan): PaidPlan | undefined => (plan.id === "free" ? "team" : plan.id === "team" ? "business" : undefined);

/**
 * Starts a Checkout for the caller's company and records it in Neon first. Owners and admins only:
 * the caller must check the role before this. Returns the Stripe page's address.
 */
async function startCheckout(tenant: TenantContext, data: TenantData, plan: PaidPlan): Promise<string> {
  const lookupKey = await data.run((query) => lookupKeyOf(query, plan), { readOnly: true });
  const checkout = await createCheckout({ lookupKey, orgId: tenant.orgId, email: tenant.email, returnUrl: `${env.BETTER_AUTH_URL}/billing` });
  await data.run((query) => recordCheckout(query, tenant, checkout.id, plan));
  console.log(JSON.stringify({ event: "checkout_started", requestId: tenant.requestId, orgId: tenant.orgId, plan }));
  return checkout.url;
}

/**
 * Gives a report's calls back when it did not start after all (no orders in those months, or the
 * same report was already running), so a company pays only for work that runs.
 */
export async function refundReport(tenant: TenantContext, period: { from: string; to: string }): Promise<void> {
  await refundCalls(tenant, reportCost(period.from, period.to));
}

/** What to tell someone at the limit: when it resets, and how to get more. */
export async function limitReached(tenant: TenantContext, data: TenantData, spend: Exclude<Spend, { needPlan: true } | { ok: true }>, month = monthOf()): Promise<ReturnType<typeof errorResult>> {
  const lines = [
    `Monthly limit reached: your company has used ${spend.used.toLocaleString("en-US")} of the ${spend.limit.toLocaleString("en-US")} calls in its ${spend.plan.name} plan this month. Nothing was done by this call.`,
    `The count starts again on ${resetsAt(month).slice(0, 10)}. get_my_plan shows the plan and this month's use.`,
  ];
  const next = nextPlan(spend.plan);
  if (upgradesShown() && next) {
    if (tenant.role !== "admin") {
      lines.push("Only a company owner or admin can upgrade the plan. Tell the user to ask one.");
    } else {
      try {
        const url = await startCheckout(tenant, data, next);
        lines.push(`To get more now, the user can upgrade on Stripe's secure page (it opens outside the chat; the plan changes once Stripe confirms the payment): ${url}`);
      } catch (error) {
        // Written down (with no secret in it), so a missing link can be explained from the logs.
        console.error(JSON.stringify({ event: "checkout_error", requestId: tenant.requestId, orgId: tenant.orgId, error: error instanceof Error ? error.message.slice(0, 300) : "unknown" }));
        lines.push("The user can ask to upgrade the plan with upgrade_plan.");
      }
    }
  }
  return errorResult(lines.join("\n"));
}

/**
 * The charge for a sales report, before it starts: the plan must include reports, a report that
 * uses a large share of the month's calls is confirmed by the person first (a form), and then the
 * calls are counted. Returns an answer to give instead, or undefined to go ahead.
 */
export async function chargeForReport(
  server: McpServer,
  ctx: ServerContext,
  tool: string,
  caller: { tenant: TenantContext; data: TenantData },
  period: { from: string; to: string },
  args: Record<string, unknown>,
  confirmation?: { token: string; typed: string },
): Promise<Record<string, unknown> | undefined> {
  const { tenant, data } = caller;
  let plan: Plan;
  try {
    plan = await data.run((query) => readPlan(query, tenant.orgId), { readOnly: true });
  } catch (error) {
    return databaseError(tool, tenant, error);
  }
  if (!plan.reports) {
    const how = upgradesShown() ? " A company owner or admin can upgrade with upgrade_plan." : "";
    return errorResult(`Sales reports are not part of the ${plan.name} plan, so no report was started.${how}`);
  }
  const cost = reportCost(period.from, period.to);
  if (cost >= plan.monthly_calls * CONFIRM_SHARE) {
    const check = await confirmerOf(server).confirm(ctx, tool, args, {
      summary: `This report covers ${period.from} to ${period.to} and uses ${shareText(cost, plan)}.`,
      word: "yes",
    }, confirmation);
    if (!check.ok) return check.result;
  }
  const spent = await spendCalls(tenant, cost);
  if (!spent.ok) return limitReached(tenant, data, spent);
  return undefined;
}



export function registerBillingTools(server: McpServer, caller: { tenant: TenantContext; data: TenantData }): void {
  const { tenant, data } = caller;

  // ---- get_my_plan ----
  server.registerTool(
    "get_my_plan",
    {
      title: "Show my plan and usage",
      description:
        "Shows on SCREEN the company's plan, how many tool calls it has used this month out of its limit, and when the count starts again. Free to call: it never counts against the limit. " +
        "Use it when the user asks about their plan, usage, limit or billing, or after an upgrade to check that it went through.",
      inputSchema: z.object({}),
      outputSchema: myPlanShape,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: showsWidget("plan"),
    },
    async () => {
      const month = monthOf();
      let billing: Awaited<ReturnType<typeof readBilling>>;
      let plans: Plan[];
      try {
        [billing, plans] = await data.run(async (query) => [await readBilling(query, tenant.orgId), await listPlans(query)] as const, { readOnly: true });
      } catch (error) {
        return databaseError("get_my_plan", tenant, error);
      }
      const used = await readUsage(tenant, month);
      const shown = upgradesShown();
      const result: MyPlan = {
        plan: billing.plan,
        status: billing.status,
        month,
        used,
        limit: billing.plan.monthly_calls,
        resets_at: resetsAt(month),
        plans: shown ? plans : [],
        can_upgrade: shown && tenant.role === "admin" && nextPlan(billing.plan) !== undefined,
      };
      const lines = [
        `Plan: ${billing.plan.name}${billing.plan.price_usd ? ` ($${billing.plan.price_usd}/month)` : ""}, subscription ${billing.status}.`,
        `This month (${month}): ${used.toLocaleString("en-US")} of ${billing.plan.monthly_calls.toLocaleString("en-US")} calls used. The count starts again on ${result.resets_at.slice(0, 10)}.`,
        `Reports: ${billing.plan.reports ? "included" : "not included"}. Bulk imports: ${billing.plan.imports ? "included" : "not included"}.`,
      ];
      if (result.can_upgrade) lines.push("An upgrade is made with upgrade_plan, on Stripe's own page.");
      return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: result };
    },
  );

  // ---- upgrade_plan (owners and admins) ----
  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan",
      description:
        "Starts an upgrade to the Team or Business plan: it opens Stripe's secure payment page for the user, outside the chat. Only a company owner or admin may use it; for a member it returns a permission error, so do not retry. " +
        "Use it ONLY when the user asks to upgrade. Never ask the user for card details: payment happens on Stripe's page. The plan changes only once Stripe confirms the payment; check with get_my_plan afterwards.",
      inputSchema: z.object({ plan: z.enum(PAID_PLANS).describe("team ($19/month) or business ($79/month)") }),
      outputSchema: z.object({ plan: z.enum(PAID_PLANS), checkout_url: z.string().optional(), changed: z.boolean().describe("Always false here: the plan changes when Stripe confirms") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ plan }, ctx) => {
      if (tenant.role !== "admin") return errorResult("403 Forbidden: only a company owner or admin can change the plan. Ask one of them.");
      // Each call may start a Stripe Checkout, so it counts as a write (at most 20 a minute).
      const limited = await writeLimit("upgrade_plan", tenant);
      if (limited) return limited;
      if (!upgradesShown()) return errorResult("Plans are not changed from this app. The company owner can manage the plan on Stripe's site.");
      const done = (text: string, url?: string) => ({ content: [{ type: "text" as const, text }], structuredContent: { plan, ...(url ? { checkout_url: url } : {}), changed: false } });

      // Back from the payment page (URL-mode elicitation): the plan is NOT changed by this; only
      // Stripe's webhook changes it. The SDK has already checked this requestState's seal.
      if (canOpenUrl(ctx) && ctx.mcpReq.requestState() !== undefined) {
        const answer = inputResponse(ctx.mcpReq.inputResponses, "checkout");
        const opened = answer.kind === "elicit" && answer.action === "accept";
        return done(
          opened
            ? "The user opened Stripe's payment page. The plan changes as soon as Stripe confirms the payment, usually within a minute: check with get_my_plan before saying it is done."
            : "The user did not open the payment page, so nothing was changed.",
        );
      }

      let current: Plan;
      try {
        current = await data.run((query) => readPlan(query, tenant.orgId), { readOnly: true });
      } catch (error) {
        return databaseError("upgrade_plan", tenant, error);
      }
      if (current.id === plan) return done(`The company is already on the ${current.name} plan. Nothing was changed.`);
      if (current.id === "business") return errorResult("The company is on the top plan already. To move to a smaller plan, the owner changes it on Stripe's site.");

      let url: string;
      try {
        url = await startCheckout(tenant, data, plan);
      } catch (error) {
        if (error instanceof StripeError) return errorResult(`${error.message} Nothing was changed.`);
        return databaseError("upgrade_plan", tenant, error);
      }

      if (canOpenUrl(ctx)) {
        return inputRequired({
          inputRequests: {
            checkout: inputRequired.elicitUrl({
              message: `Open Stripe's secure page to pay for the ${plan === "team" ? "Team" : "Business"} plan. Card details go to Stripe only, never to this chat.`,
              url,
            }),
          },
          requestState: await confirmerOf(server).codec.mint({ tool: "upgrade_plan", args: plan }, ctx),
        });
      }
      // Apps without URL-mode elicitation: the same page, as a link the user opens.
      return done(
        `Give the user this link to Stripe's secure payment page (it opens outside the chat): ${url}\nThe plan changes once Stripe confirms the payment. Then check with get_my_plan. Never ask the user for card details.`,
        url,
      );
    },
  );
}
