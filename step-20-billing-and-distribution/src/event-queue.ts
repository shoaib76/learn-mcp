/**
 * Sending events to webhooks (step 15), through the queue `learn-mcp-step-20-events`.
 *
 *   order saved (with its event, in one transaction)
 *        -> publishEvents():      { kind: "publish" }   "this company has new events"
 *        -> publish (consumer):   takes the company's unsent events, finds who subscribed,
 *                                 and puts one { kind: "deliver" } message per event and subscriber
 *        -> deliver (consumer):   checks, signs and POSTs one event to one webhook
 *
 * So create_order never waits for a slow app, and one slow or broken app never delays another.
 * A queue delivers each message AT LEAST once, so every step is safe to run twice: publish only
 * takes events not taken before, and deliver skips an event this subscriber already got. Apps
 * also get the event's id, so a copy that still slips through can be ignored.
 *
 * Every message carries the tenant envelope. A delivery re-checks, in D1, NOW, that the subscriber
 * is still a member of the company: someone removed since they subscribed gets nothing, and their
 * subscription is deleted.
 */
import { env } from "cloudflare:workers";
import { z } from "zod";
import { span } from "./telemetry";
import { companyEventsOf, type Subscription } from "./company-events";
import { eventById, takeUnpublished, type EventOccurrence } from "./events";
import { recheckEnvelope, serviceTenant, tenantEnvelope, type TenantContext, type TenantEnvelope } from "./tenant";
import { databaseFor } from "./tenant-router";
import { postSigned, secretBytes } from "./webhooks";

const envelope = z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string() }) satisfies z.ZodType<TenantEnvelope>;
export const eventMessage = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("publish"), tenant: envelope }),
  z.object({ kind: z.literal("deliver"), tenant: envelope, subscriptionId: z.string().min(1).max(100), eventId: z.uuid() }),
]);
export type EventMessage = z.infer<typeof eventMessage>;

/** How many events one publish message takes. If there are more, it queues another publish. */
const PUBLISH_BATCH = 50;

/**
 * Called by a tool AFTER its transaction committed. If the queue cannot be reached, the events are
 * still safe in Neon: polling apps see them at once, and the 5-minute sweep (company-events.ts)
 * sends them to webhooks later. So a failure here is logged and never fails the tool.
 */
export async function publishEvents(tenant: TenantContext): Promise<void> {
  try {
    await span("queue.send", { "queue.name": "events", "queue.messages": 1, "org.id": tenant.orgId }, () =>
      env.EVENTS.send({ kind: "publish", tenant: tenantEnvelope(tenant) } satisfies EventMessage),
    );
  } catch {
    console.error(JSON.stringify({ event: "events_publish_error", requestId: tenant.requestId, orgId: tenant.orgId }));
  }
}

/** Thrown when a delivery should be tried again later. */
class TryAgain extends Error {}

export async function handleEventMessage(body: unknown): Promise<string> {
  const parsed = eventMessage.safeParse(body);
  if (!parsed.success) return "unreadable";
  return parsed.data.kind === "publish" ? publish(parsed.data.tenant) : deliver(parsed.data);
}

/** Publishing is the server's own job: no person is behind it, so it runs as a service identity. */
async function publish(tenant: TenantEnvelope): Promise<string> {
  const service = await serviceTenant(env.DB, tenant, "events");
  const company = companyEventsOf(tenant);
  return databaseFor(service).run(async (query) => {
    const events = await takeUnpublished(query, tenant.orgId, PUBLISH_BATCH);
    const messages: { body: EventMessage }[] = [];
    for (const { event } of events) {
      for (const sub of await company.subscribersOf(event.name)) {
        if (wants(sub, event)) {
          messages.push({ body: { kind: "deliver", tenant: { orgId: tenant.orgId, userId: sub.userId, requestId: tenant.requestId }, subscriptionId: sub.id, eventId: event.eventId } });
        }
      }
    }
    // Sent INSIDE the transaction: if sending fails, the events are not marked as taken.
    for (let i = 0; i < messages.length; i += 100) await env.EVENTS.sendBatch(messages.slice(i, i + 100));
    if (events.length === PUBLISH_BATCH) await env.EVENTS.send({ kind: "publish", tenant } satisfies EventMessage);
    return `${events.length} events, ${messages.length} deliveries`;
  });
}

/** The subscription's own filter (order.created may ask for a smallest total). */
export function wants(sub: Pick<Subscription, "name" | "arguments">, event: Pick<EventOccurrence, "name" | "data">): boolean {
  if (sub.name !== event.name) return false;
  const min = sub.arguments.min_total;
  return typeof min !== "number" || Number(event.data.total) >= min;
}

async function deliver(message: Extract<EventMessage, { kind: "deliver" }>): Promise<string> {
  const { tenant, subscriptionId, eventId } = message;
  const company = companyEventsOf(tenant);
  const sub = await company.get(subscriptionId);
  // Gone, ended, or not this user's: nothing to do.
  if (!sub || sub.userId !== tenant.userId) return "no subscription";
  if (await company.wasSent(sub.id, eventId)) return "duplicate";

  // Authority at run time: is the subscriber still in the company?
  const check = await recheckEnvelope(env.DB, tenant);
  if (!check.ok) {
    await company.remove(sub.id);
    return "refused";
  }
  // Read AS the subscriber: row-level security shows only their company's events.
  const row = await databaseFor(check.tenant).run((query) => eventById(query, tenant.orgId, eventId), { readOnly: true });
  if (!row || !wants(sub, row.event)) return "no event";

  const secrets = [sub.secret, ...(sub.oldSecret && (sub.oldSecretUntil ?? 0) > Date.now() ? [sub.oldSecret] : [])].map(secretBytes).filter((s) => s !== undefined);
  // The webhook-id is the event's id, as ChatGPT asks, so a receiver can drop a copy by either.
  const sent = await postSigned(sub.url, secrets, sub.id, eventId, { ...row.event, cursor: null });
  if (sent.ok) {
    await company.markSent(sub.id, eventId);
    return "sent";
  }
  // Never retried: an address that is not public any more, and the two "do not retry" answers.
  if (sent.reason === "address" || sent.status === 410 || sent.status === 413) return `dropped (${sent.reason}${sent.status ? ` ${sent.status}` : ""})`;
  throw new TryAgain(sent.reason);
}
