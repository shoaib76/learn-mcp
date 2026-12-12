/**
 * CompanyEvents (step 15): ONE Durable Object per company, holding its webhook subscriptions.
 *
 * Why one per company, and not in each person's UserState (step 11)? A company-wide event such as
 * sales.threshold_reached goes to every subscriber in the company. With one object per company,
 * the sender asks ONE place "who wants this?". With one per person, it would have to know every
 * member and ask each of them. The price: this object holds every member's subscriptions, so it
 * must keep them apart itself (each subscription records its user, and only that user can change
 * or remove it). NOTES.md explains the choice.
 *
 * Its name is "org:<orgId>", from the verified company (tenantObjectName), never from input.
 * It stores, in its own storage:
 *   org                    the company id (for the sweep below)
 *   sub:<id>               a subscription: who, which event, where to, the secret, when it ends
 *   verified:<user>:<url>  until when a callback URL passed the verification handshake
 *   sent:<sub>:<event>     a delivery that succeeded, so a second copy is not sent
 *
 * While it has subscriptions, an alarm wakes it every 5 minutes. It tidies old entries and asks the
 * queue to send any events that were saved but not sent (the "sweep"), for example because the
 * queue could not be reached just after an order was saved.
 */
import { DurableObject, exports } from "cloudflare:workers";
import type { EventName } from "./events";
import { tenantObjectName, type TenantContext } from "./tenant";

/** Subscriptions last at most a day: the app refreshes them before `refreshBefore`. */
export const MAX_TTL_MS = 24 * 60 * 60 * 1000;
export const MIN_TTL_MS = 5 * 60 * 1000;
/** Per person in a company. */
export const MAX_SUBSCRIPTIONS = 20;
/** How long a passed verification counts for one person and URL. */
export const VERIFIED_FOR_MS = 24 * 60 * 60 * 1000;
/** After an app changes its secret, the old one also signs for this long. */
const OLD_SECRET_MS = 60 * 60 * 1000;
const SWEEP_MS = 5 * 60 * 1000;
const KEEP_SENT_MS = 7 * 24 * 60 * 60 * 1000;

export type Subscription = {
  id: string;
  userId: string;
  name: EventName;
  /** Only numbers so far (min_total). A Durable Object can return only plain data. */
  arguments: Record<string, number>;
  url: string;
  secret: string;
  oldSecret?: string;
  oldSecretUntil?: number;
  expiresAt: number;
};

export type Saved = { ok: true; expiresAt: number } | { ok: false; max: number };

export function companyEventsOf(tenant: Pick<TenantContext, "orgId">): DurableObjectStub<CompanyEvents> {
  // Step 18: the class this Worker exports, reached through `exports` (typed, no binding needed).
  return exports.CompanyEvents.getByName(tenantObjectName({ orgId: tenant.orgId, userId: "" }, "company"));
}

export class CompanyEvents extends DurableObject<Env> {
  /** Adds or refreshes a subscription (the same id means the same person, event, arguments and URL). */
  async save(orgId: string, sub: Omit<Subscription, "expiresAt" | "oldSecret" | "oldSecretUntil">, ttlMs: number): Promise<Saved> {
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    const before = this.active(now).find((s) => s.id === sub.id);
    if (!before && this.active(now).filter((s) => s.userId === sub.userId).length >= MAX_SUBSCRIPTIONS) return { ok: false, max: MAX_SUBSCRIPTIONS };
    const next: Subscription = { ...sub, expiresAt: now + ttlMs };
    if (before && before.secret !== sub.secret) Object.assign(next, { oldSecret: before.secret, oldSecretUntil: now + OLD_SECRET_MS });
    else if (before?.oldSecret) Object.assign(next, { oldSecret: before.oldSecret, oldSecretUntil: before.oldSecretUntil });
    kv.put("org", orgId);
    kv.put(`sub:${sub.id}`, next);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + SWEEP_MS);
    return { ok: true, expiresAt: next.expiresAt };
  }

  /** Removes a subscription. Only its own user can: the id is built from the user, URL, event and arguments. */
  async remove(id: string): Promise<void> {
    this.ctx.storage.kv.delete(`sub:${id}`);
  }

  async get(id: string): Promise<Subscription | null> {
    const sub = this.ctx.storage.kv.get<Subscription>(`sub:${id}`);
    return sub && sub.expiresAt > Date.now() ? sub : null;
  }

  /** The live subscriptions to one event. */
  async subscribersOf(name: EventName): Promise<Subscription[]> {
    return this.active(Date.now()).filter((s) => s.name === name);
  }

  async isVerified(userId: string, url: string): Promise<boolean> {
    return (this.ctx.storage.kv.get<number>(`verified:${userId}:${url}`) ?? 0) > Date.now();
  }

  async markVerified(userId: string, url: string): Promise<void> {
    this.ctx.storage.kv.put(`verified:${userId}:${url}`, Date.now() + VERIFIED_FOR_MS);
  }

  async wasSent(subId: string, eventId: string): Promise<boolean> {
    return this.ctx.storage.kv.get(`sent:${subId}:${eventId}`) !== undefined;
  }

  async markSent(subId: string, eventId: string): Promise<void> {
    this.ctx.storage.kv.put(`sent:${subId}:${eventId}`, Date.now());
  }

  /** Tidies up, and while there are subscriptions, asks the queue to send what is waiting. */
  async alarm(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    for (const [key, value] of kv.list<unknown>()) {
      if (key.startsWith("sub:") && (value as Subscription).expiresAt <= now) kv.delete(key);
      else if (key.startsWith("verified:") && (value as number) <= now) kv.delete(key);
      else if (key.startsWith("sent:") && (value as number) < now - KEEP_SENT_MS) kv.delete(key);
    }
    const orgId = kv.get<string>("org");
    if (this.active(now).length === 0 || !orgId) return; // no alarm: the object can rest
    // No person is behind the sweep: the queue consumer runs it as the server's own service identity.
    await this.env.EVENTS.send({ kind: "publish", tenant: { orgId, userId: "service:events", requestId: crypto.randomUUID() } });
    await this.ctx.storage.setAlarm(now + SWEEP_MS);
  }

  private active(now: number): Subscription[] {
    return [...this.ctx.storage.kv.list<Subscription>({ prefix: "sub:" })].map(([, s]) => s).filter((s) => s.expiresAt > now);
  }
}
