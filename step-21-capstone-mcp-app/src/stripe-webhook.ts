/**
 * POST /stripe/webhook (step 20): Stripe tells us a payment or a subscription changed.
 *
 * Nobody is signed in here, so every step is a check:
 *   1. The Stripe-Signature header must be good and recent (stripe.ts). Anything else gets 400.
 *   2. The company comes from OUR record of the Checkout (or of the subscription it started), found
 *      with one narrow lookup (tenant-router.ts). Never from metadata, client_reference_id or any
 *      other field the person or the page could set.
 *   3. That company is then set for the transaction like any other request (databaseFor), and
 *      the change is applied once, in order (billing.ts).
 *   4. The usage counter gets the new plan at once (usage.ts).
 * Stripe retries until it gets a 2xx, so an event we choose to ignore still gets 200.
 */
import { env } from "cloudflare:workers";
import { applyStripeChange, checkoutPlan, planForLookupKey, readPlan, type StripeChange } from "./billing";
import type { Query } from "./db";
import type { PlanId } from "./plans";
import { readSignedEvent, type StripeEvent } from "./stripe";
import { serviceTenant } from "./tenant";
import { companyForStripe, databaseFor } from "./tenant-router";
import { usageOf } from "./usage";

/** A Stripe event is a few KB. Refuse anything far bigger before reading it. */
const MAX_BODY = 64 * 1024;

/** Subscription states in which the company keeps what it paid for. Anything else falls back to Free. */
const KEEPS_PLAN = new Set(["active", "trialing", "past_due"]);

type Target = { kind: "checkout" | "subscription"; id: string };

/** Which Stripe id to look the company up by, or undefined for an event we do not use. */
function targetOf(event: StripeEvent): Target | undefined {
  const id = event.data.object.id;
  if (typeof id !== "string") return undefined;
  if (event.type === "checkout.session.completed") return { kind: "checkout", id };
  if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") return { kind: "subscription", id };
  return undefined;
}

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** Turns the event into our words, reading the plan from Neon (never from the event's metadata). */
async function changeOf(query: Query, orgId: string, event: StripeEvent): Promise<StripeChange | undefined> {
  const object = event.data.object;
  const base = { eventId: event.id, type: event.type, createdAt: new Date(event.created * 1000) };
  if (event.type === "checkout.session.completed") {
    const sessionId = String(object.id);
    const plan = await checkoutPlan(query, orgId, sessionId);
    if (!plan) return undefined;
    return { ...base, plan, status: "active", sessionId, customerId: text(object.customer), subscriptionId: text(object.subscription) };
  }
  const status = text(object.status) ?? "canceled";
  if (event.type === "customer.subscription.deleted" || !KEEPS_PLAN.has(status)) return { ...base, plan: "free", status };
  // Which Price the subscription is on now. It comes from Stripe's signed event, and is matched
  // against OUR plans table: an unknown price changes nothing.
  const items = (object.items as { data?: { price?: { lookup_key?: unknown } }[] } | undefined)?.data ?? [];
  const key = text(items[0]?.price?.lookup_key);
  const plan: PlanId | undefined = key ? await planForLookupKey(query, key) : undefined;
  return plan ? { ...base, plan, status } : undefined;
}

export async function handleStripeWebhook(request: Request): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return new Response("Too large", { status: 413 });
  const body = await request.text();
  if (body.length > MAX_BODY) return new Response("Too large", { status: 413 });

  const event = await readSignedEvent(body, request.headers.get("stripe-signature"));
  if (!event) {
    console.log(JSON.stringify({ event: "stripe_webhook", outcome: "bad_signature" }));
    return new Response("Bad signature", { status: 400 });
  }
  const log = (outcome: string, orgId?: string) =>
    console.log(JSON.stringify({ event: "stripe_webhook", outcome, stripeEvent: event.id, type: event.type, ...(orgId ? { orgId } : {}) }));

  const target = targetOf(event);
  if (!target) {
    log("not_used");
    return Response.json({ received: true });
  }
  const orgId = await companyForStripe(target.kind, target.id);
  if (!orgId) {
    // Not a Checkout this server started (or not for any company we know): change nothing.
    log("unknown_company");
    return Response.json({ received: true });
  }

  const requestId = crypto.randomUUID();
  // The server acting as itself: no person is behind a webhook (book lesson 20.14).
  const service = await serviceTenant(env.DB, { orgId, userId: "stripe", requestId }, "stripe-webhook");
  const result = await databaseFor(service).run(async (query) => {
    const change = await changeOf(query, orgId, event);
    if (!change) return { outcome: "not_applicable" as const };
    const outcome = await applyStripeChange(query, orgId, change);
    return { outcome, plan: await readPlan(query, orgId) };
  });
  if (result.outcome === "applied" && "plan" in result && result.plan) await usageOf(service).setPlan(result.plan);
  log(result.outcome, orgId);
  return Response.json({ received: true, outcome: result.outcome });
}
