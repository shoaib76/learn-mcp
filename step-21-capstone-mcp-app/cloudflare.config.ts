/**
 * Cloudflare settings for Stockroom Inventory's Worker, read by the Cloudflare CLI (`cf`), the
 * Vite plugin and the tests.
 *
 * One file, three modes (see stages.ts for every name and ID):
 *   npm run dev                 -> mode "development": everything local, Neon branch dev
 *   npm run deploy:staging      -> mode "staging":     learn-mcp-step-21-staging, Neon branch staging
 *   npm run deploy:production   -> mode "live":        learn-mcp-step-21, Neon branch production
 * The tests run in mode "test", which is treated like development. A bare `npx cf deploy` (mode
 * "production" by cf's default) is refused by stageFromMode, so production needs --mode live.
 *
 * Each mode returns its OWN complete config: cf does not merge one mode into another the way
 * Wrangler's [env] sections did, so nothing can leak from production into staging by accident.
 */
import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { STAGES, stageFromMode } from "./stages.ts";

export default defineConfig(({ mode }) => {
  const stage = stageFromMode(mode);
  const s = STAGES[stage];
  const local = stage === "development";

  return {
    // From step 11 the bootcamp uses a second free Cloudflare account, because the first one has no
    // room for more Hyperdrive configurations. This line stops a deploy to the wrong account. Not a secret.
    accountId: "08302eada1378cbbd6daa8685140cb97",
    worker: {
      name: s.worker,
      // The Worker's code. Importing it (with type "cf-worker") lets cf type `env` and `exports` from it.
      entrypoint,
      // The day this step was created (in UTC). No nodejs_compat flag: Node.js compatibility
      // (which the pg driver needs) is on by default for dates from 2026-08-04.
      compatibilityDate: "2026-12-12",
      // Gives the public https://<worker>.<your-subdomain>.workers.dev address.
      workersDev: true,
      // A custom domain (for example mcp.stockroom.example) would go here, for production only:
      //   domains: stage === "production" ? ["mcp.your-domain.com"] : undefined,
      // It needs a domain whose DNS is on Cloudflare. This bootcamp account has none, so the
      // workers.dev address is the production address (see NOTES.md).

      // Workers Logs (every console line, searchable) and traces (every request, with the
      // spans in src/telemetry.ts). Every request while the traffic is small; lower the rate later.
      observability: {
        enabled: true,
        logs: { enabled: true, headSamplingRate: 1, invocationLogs: true },
        traces: { enabled: true, headSamplingRate: 1 },
      },

      env: {
        // Not secrets. For `npm run dev`, .dev.vars may set BETTER_AUTH_URL too.
        BETTER_AUTH_URL: bindings.text(s.url),

        // Secrets: declared here, values set outside this file. On Cloudflare, ONE value per Worker
        // (so staging and production never share a key); on your computer, in .dev.vars.
        BETTER_AUTH_SECRET: bindings.secret(),
        // Seals the confirmations destructive tools ask for (src/confirm.ts).
        CONFIRM_KEY: bindings.secret(),
        // Extra C: Stripe, TEST MODE only (src/stripe.ts refuses a live key). The secret key starts
        // sk_test_, the webhook's signing secret starts whsec_.
        STRIPE_SECRET_KEY: bindings.secret(),
        STRIPE_WEBHOOK_SECRET: bindings.secret(),
        // "off" hides upgrade links (a ChatGPT directory listing may not show them). Directory
        // listing is not one of this capstone's extras, so it stays "on". The limits stay either way.
        SHOW_UPGRADE_LINKS: bindings.text("on"),

        // D1: auth data only (users, sessions, companies, members, OAuth clients, the tenant directory).
        DB: bindings.d1({ name: s.d1.name, id: s.d1.id }),

        // Hyperdrive: warm connections to Neon, as stockroom_app (no BYPASSRLS), query caching OFF.
        // On your computer there is no Hyperdrive: scripts/dev.ts passes your dev branch's address in
        // through this environment variable, so no password is ever written in this file.
        HYPERDRIVE: bindings.hyperdrive({
          id: s.hyperdrive,
          dev: { connectionString: local ? process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE : undefined },
        }),

        // Extra A: the purchase-order Workflow (src/po-workflow.ts). The Durable Objects need no
        // binding: the code reaches them through `exports` from cloudflare:workers.
        PURCHASE_ORDERS: bindings.workflow({ name: s.workflow, worker: s.worker, exportName: "PurchaseOrderWorkflow" }),

        // At most 100 tool calls in 10 seconds per person (src/guard.ts).
        CALL_LIMIT: bindings.rateLimit({ namespace: s.rateLimitNamespace, simple: { limit: 100, period: 10 } }),
      },

      // The classes Cloudflare runs for this Worker. "sqlite" is the Durable Object storage the free
      // plan includes. (Wrangler's "migrations" list is not needed any more: cf works out the change.)
      exports: {
        // Extra B: each person's purchase-order draft and write limit (src/user-state.ts).
        UserState: exports.durableObject({ storage: "sqlite" }),
        // Extra C: each company's monthly usage (src/usage.ts).
        CompanyUsage: exports.durableObject({ storage: "sqlite" }),
        // Extra A: one run per purchase order.
        PurchaseOrderWorkflow: exports.workflow({ name: s.workflow }),
      },
    },
  };
});
