/**
 * Stripe setup (extra C), TEST MODE only. Safe to run again: it never makes a second copy.
 *
 *   npm run stripe:setup              the Team and Business products, each with a monthly price
 *                                      that carries our lookup key (inventory_team_monthly, ...)
 *   npm run stripe:webhook            also the webhook endpoint for the PRODUCTION Worker's
 *                                      /stripe/webhook, with the events the server uses
 *   npm run stripe:webhook -- --staging   the same for the STAGING Worker
 *
 * It reads STRIPE_SECRET_KEY from .dev.vars (git-ignored) and refuses any key that is not a test key.
 * The webhook's signing secret (whsec_...) is shown by Stripe only once, when the endpoint is made:
 * this script writes it straight into .dev.vars.production (or .dev.vars.staging) for the deploy's --secrets-file, and
 * never prints it, so it never lands in a terminal log or a chat.
 *
 * The prices come from db/migrations/0003_billing.sql, so the plan table and Stripe agree.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { STAGES } from "../stages.ts";

if (existsSync(".dev.vars")) process.loadEnvFile(".dev.vars");
const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!/^(sk|rk)_test_/.test(key)) {
  console.error("STRIPE_SECRET_KEY in .dev.vars must be a Stripe TEST key (it starts sk_test_). Nothing was done.");
  process.exit(1);
}

const PLANS = [
  { lookupKey: "inventory_team_monthly", name: "Stockroom Inventory Team", cents: 4900, description: "5,000 tool calls a month: stock, purchase orders with approvals, the dashboard" },
  { lookupKey: "inventory_business_monthly", name: "Stockroom Inventory Business", cents: 14900, description: "25,000 tool calls a month: stock, purchase orders with approvals, the dashboard" },
];
const EVENTS = ["checkout.session.completed", "customer.subscription.updated", "customer.subscription.deleted"];

async function stripe(method: "GET" | "POST", path: string, form?: Record<string, string>): Promise<Record<string, any>> { // any: Stripe's replies
  const response = await fetch(`https://api.stripe.com${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
    body: form ? new URLSearchParams(form) : undefined,
  });
  const body = (await response.json()) as Record<string, any>; // any: Stripe's replies
  if (!response.ok) throw new Error(`Stripe ${method} ${path}: ${body.error?.message ?? response.status}`);
  return body;
}

for (const plan of PLANS) {
  const found = await stripe("GET", `/v1/prices?active=true&lookup_keys[]=${plan.lookupKey}`);
  if (found.data.length > 0) {
    console.log(`OK    ${plan.name}: the price with lookup key ${plan.lookupKey} is already there`);
    continue;
  }
  const product = await stripe("POST", "/v1/products", { name: plan.name, description: plan.description });
  await stripe("POST", "/v1/prices", {
    product: product.id,
    currency: "usd",
    unit_amount: String(plan.cents),
    "recurring[interval]": "month",
    lookup_key: plan.lookupKey,
    nickname: `${plan.name} monthly`,
  });
  console.log(`MADE  ${plan.name}: $${plan.cents / 100} a month, lookup key ${plan.lookupKey}`);
}

if (process.argv.includes("--webhook")) {
  // --staging makes the staging Worker's endpoint instead, with its secret in .dev.vars.staging.
  const where = process.argv.includes("--staging") ? "staging" : "production";
  const url = `${STAGES[where].url}/stripe/webhook`;
  const endpoints = await stripe("GET", "/v1/webhook_endpoints?limit=100");
  if (endpoints.data.some((e: { url: string }) => e.url === url)) {
    console.log(`OK    the webhook for ${url} is already there. Its secret cannot be read again: if .dev.vars.${where} has no STRIPE_WEBHOOK_SECRET, delete the endpoint in Stripe's dashboard and run this again.`);
  } else {
    const form: Record<string, string> = { url, description: `Stockroom Inventory, learn-mcp step 21 (${where})` };
    EVENTS.forEach((event, i) => (form[`enabled_events[${i}]`] = event));
    const endpoint = await stripe("POST", "/v1/webhook_endpoints", form);
    // Into .dev.vars.production, replacing any old line. Never printed.
    const file = `.dev.vars.${where}`;
    const old = existsSync(file) ? readFileSync(file, "utf8") : "";
    const kept = old.split(/\r?\n/).filter((line) => line && !line.startsWith("STRIPE_WEBHOOK_SECRET=") && !line.startsWith("STRIPE_SECRET_KEY="));
    writeFileSync(file, [...kept, `STRIPE_SECRET_KEY=${key}`, `STRIPE_WEBHOOK_SECRET=${endpoint.secret}`, ""].join("\n"));
    console.log(`MADE  the webhook for ${url} (${EVENTS.join(", ")}). Its signing secret and the Stripe key are in ${file} (not shown here).`);
  }
}
