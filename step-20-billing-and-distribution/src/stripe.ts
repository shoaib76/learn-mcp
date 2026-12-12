/**
 * Stripe, in TEST MODE only (step 20). The one file that reads the Stripe secrets and talks to
 * Stripe's API. Payment happens on Stripe's own Checkout page, outside the chat: this server never
 * sees a card number, and no tool or form ever asks for one.
 *
 *   createCheckout()       starts a Checkout for a subscription, on the server, for one company
 *   readSignedEvent()      checks the Stripe-Signature header of a webhook, then reads the event
 */
import { env } from "cloudflare:workers";

const API = "https://api.stripe.com";

/** A webhook older than this is refused, so a captured one cannot be sent again days later. */
export const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

export class StripeError extends Error {}

/** The secret key, refusing anything but a test key: this bootcamp never touches real money. */
function secretKey(): string {
  const key = env.STRIPE_SECRET_KEY ?? "";
  if (!/^(sk|rk)_test_/.test(key)) throw new StripeError("Billing is not set up: STRIPE_SECRET_KEY must be a Stripe TEST key (sk_test_...).");
  return key;
}

// The tests answer Stripe's API themselves, through a service binding that exists only there.
// (`any`-free: it is either a Fetcher or not there.)
const fakeStripe = (env as unknown as { FAKE_STRIPE?: Fetcher }).FAKE_STRIPE;

async function stripe(method: "GET" | "POST", path: string, form?: Record<string, string>): Promise<Record<string, unknown>> {
  const init: RequestInit = {
    method,
    headers: { authorization: `Bearer ${secretKey()}`, "content-type": "application/x-www-form-urlencoded" },
    ...(form ? { body: new URLSearchParams(form).toString() } : {}),
  };
  const response = fakeStripe ? await fakeStripe.fetch(`http://fake-stripe${path}`, init) : await fetch(`${API}${path}`, init);
  const body = (await response.json()) as Record<string, unknown>;
  // Only Stripe's error type goes anywhere: its message could quote what we sent.
  if (!response.ok) throw new StripeError(`Stripe refused the request (${String((body.error as { type?: string } | undefined)?.type ?? response.status)}).`);
  return body;
}

export type Checkout = { id: string; url: string };

/**
 * Starts a Stripe Checkout for one plan. The caller records the session id against the company in
 * Neon BEFORE giving the link out; the webhook later finds the company from that record only.
 * client_reference_id is shown in Stripe's dashboard to help a person, and is never trusted.
 */
export async function createCheckout(options: { lookupKey: string; orgId: string; email: string; returnUrl: string }): Promise<Checkout> {
  const prices = await stripe("GET", `/v1/prices?active=true&lookup_keys[]=${encodeURIComponent(options.lookupKey)}`);
  const price = (prices.data as { id: string }[] | undefined)?.[0];
  if (!price) throw new StripeError("This plan has no price in Stripe yet. Run npm run stripe:setup.");
  const session = await stripe("POST", "/v1/checkout/sessions", {
    mode: "subscription",
    "line_items[0][price]": price.id,
    "line_items[0][quantity]": "1",
    success_url: `${options.returnUrl}?checkout=done`,
    cancel_url: `${options.returnUrl}?checkout=cancelled`,
    client_reference_id: options.orgId,
    ...(options.email ? { customer_email: options.email } : {}),
  });
  if (typeof session.id !== "string" || typeof session.url !== "string") throw new StripeError("Stripe did not return a Checkout page.");
  return { id: session.id, url: session.url };
}

/** The parts of a Stripe event the server reads. */
export type StripeEvent = { id: string; type: string; created: number; data: { object: Record<string, unknown> } };

/**
 * Checks Stripe's signature, then parses the event. Stripe signs `${timestamp}.${raw body}` with
 * HMAC-SHA256 and the endpoint's whsec_ secret, and sends `t=<timestamp>,v1=<hex>[,v1=...]`.
 * Returns undefined for anything that does not check out: no header, a bad signature, too old.
 */
export async function readSignedEvent(body: string, header: string | null, now = Date.now()): Promise<StripeEvent | undefined> {
  const secret = env.STRIPE_WEBHOOK_SECRET ?? "";
  if (!secret.startsWith("whsec_") || !header) return undefined;
  const parts = header.split(",").map((part) => part.split("=", 2) as [string, string | undefined]);
  const timestamp = Number(parts.find(([k]) => k === "t")?.[1]);
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v ?? "");
  if (!Number.isFinite(timestamp) || signatures.length === 0) return undefined;
  if (Math.abs(now / 1000 - timestamp) > SIGNATURE_TOLERANCE_SECONDS) return undefined;
  const expected = await hmacHex(secret, `${timestamp}.${body}`);
  if (!signatures.some((signature) => sameText(signature, expected))) return undefined;
  try {
    const event = JSON.parse(body) as StripeEvent;
    return typeof event.id === "string" && typeof event.type === "string" && typeof event.created === "number" && event.data?.object ? event : undefined;
  } catch {
    return undefined;
  }
}

export async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Compares two strings in time that does not depend on where they differ. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
