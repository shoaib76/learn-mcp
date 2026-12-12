/**
 * Cloudflare settings for this step's Worker, read by the Cloudflare CLI (`cf`), the Vite plugin
 * and the tests. Step 18 replaces step 17's wrangler.jsonc with this typed file (made by
 * `cf migrate`, then split into modes by hand).
 *
 * One file, three modes (see stages.ts for every name and ID):
 *   npm run dev                 -> mode "development": everything local, Neon step-20-dev
 *   npm run deploy:staging      -> mode "staging":     learn-mcp-step-20-staging, Neon step-20-staging
 *   npm run deploy:production   -> mode "live":        learn-mcp-step-20, Neon step-20
 * The tests run in mode "test", which is treated like development. A bare `npx cf deploy` (mode
 * "production" by cf's default) is refused by stageFromMode, so production needs --mode live.
 *
 * Each mode returns its OWN complete config: cf does not merge one mode into another the way
 * Wrangler's [env] sections did, so nothing can leak from production into staging by accident.
 */
import { bindings, defineConfig, exports, triggers } from "cf/config";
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

      // Step 17: Workers Logs (every console line, searchable) and traces (every request, with the
      // spans in src/telemetry.ts). Every request while the traffic is small; lower the rate later.
      observability: {
        enabled: true,
        logs: { enabled: true, headSamplingRate: 1, invocationLogs: true },
        traces: { enabled: true, headSamplingRate: 1 },
      },

      // From step 12: this Worker empties its own queues (src/queue-consumer.ts).
      triggers: [
        triggers.queue({
          name: s.queues.imports,
          // Up to 5 messages (of 50 rows each) at a time, or what there is after 2 seconds.
          maxBatchSize: 5,
          maxBatchTimeout: 2,
          // At most 2 copies of the consumer at once, so a big import does not flood Neon.
          maxConcurrency: 2,
          // A message that fails is tried 3 more times, 15 seconds apart, then moves to the dead-letter queue.
          maxRetries: 3,
          retryDelay: 15,
          deadLetterQueue: s.queues.importsDeadLetter,
        }),
        // The dead-letter queue: its rows are marked failed. If Neon is still down, keep trying for a
        // good while (20 times, 5 minutes apart), because after this there is no other net.
        triggers.queue({ name: s.queues.importsDeadLetter, maxBatchSize: 5, maxBatchTimeout: 2, maxRetries: 20, retryDelay: 300 }),
        // Step 15: events. A webhook that fails is tried 4 more times, a minute apart.
        triggers.queue({ name: s.queues.events, maxBatchSize: 10, maxBatchTimeout: 1, maxRetries: 4, retryDelay: 60 }),
      ],

      env: {
        // Not secrets. For `npm run dev`, .dev.vars may set BETTER_AUTH_URL too.
        BETTER_AUTH_URL: bindings.text(s.url),
        // Which embedder to use (src/worker-embedder.ts): the real model. The tests say "test".
        EMBEDDINGS: bindings.text("workers-ai"),

        // Secrets: declared here, values set outside this file. On Cloudflare, ONE value per Worker
        // (so staging and production never share a key); on your computer, in .dev.vars.
        BETTER_AUTH_SECRET: bindings.secret(),
        // Step 16: seals the confirmations destructive tools ask for (src/confirm.ts).
        CONFIRM_KEY: bindings.secret(),
        // Step 20: Stripe, TEST MODE only (src/stripe.ts refuses a live key). The secret key starts
        // sk_test_, the webhook's signing secret starts whsec_.
        STRIPE_SECRET_KEY: bindings.secret(),
        STRIPE_WEBHOOK_SECRET: bindings.secret(),
        // Step 20: "off" for a deployment listed in ChatGPT's directory, which may not show upgrade
        // links (DISTRIBUTION.md). The limits stay either way.
        SHOW_UPGRADE_LINKS: bindings.text("on"),

        // D1: auth data only (users, sessions, companies, members, OAuth clients, the tenant directory).
        DB: bindings.d1({ name: s.d1.name, id: s.d1.id }),

        // Hyperdrive: warm connections to Neon, as stockroom_app, query caching OFF.
        //   HYPERDRIVE             the SHARED database (neondb): most companies, kept apart by RLS
        //   HYPERDRIVE_ENTERPRISE  the DEDICATED database (stockroom_enterprise) of one enterprise company
        // On your computer there is no Hyperdrive: scripts/dev.ts passes your step-20-dev addresses in
        // through these environment variables, so no password is ever written in this file.
        HYPERDRIVE: bindings.hyperdrive({
          id: s.hyperdrive.shared,
          dev: { connectionString: local ? process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE : undefined },
        }),
        HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
          id: s.hyperdrive.enterprise,
          dev: { connectionString: local ? process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE : undefined },
        }),

        // Workers KV: a short-lived cache of each company's settings (org:<orgId>:settings).
        CACHE: bindings.kv({ id: s.kvId }),

        // Queues (steps 12 and 15): this Worker fills them too.
        ORDER_IMPORTS: bindings.queue({ name: s.queues.imports }),
        EVENTS: bindings.queue({ name: s.queues.events }),

        // The Workflow (step 13). The Durable Objects (steps 11 and 15) need no binding any more: the code
        // reaches them through `exports` from cloudflare:workers (src/user-state.ts, src/company-events.ts).
        SALES_REPORTS: bindings.workflow({ name: s.workflow, worker: s.worker, exportName: "SalesReportWorkflow" }),

        // Workers AI: bge-m3 embeddings (step 8). It always runs on Cloudflare, even from `npm run dev`.
        AI: bindings.ai({ dev: { remote: true } }),

        // Step 16: at most 100 tool calls in 10 seconds per person (src/guard.ts).
        CALL_LIMIT: bindings.rateLimit({ namespace: s.rateLimitNamespace, simple: { limit: 100, period: 10 } }),
      },

      // The classes Cloudflare runs for this Worker. "sqlite" is the Durable Object storage the free
      // plan includes. (Wrangler's "migrations" list is not needed any more: cf works out the change.)
      exports: {
        UserState: exports.durableObject({ storage: "sqlite" }),
        CompanyEvents: exports.durableObject({ storage: "sqlite" }),
        // Step 20: each company's monthly usage (src/usage.ts).
        CompanyUsage: exports.durableObject({ storage: "sqlite" }),
        SalesReportWorkflow: exports.workflow({ name: s.workflow }),
      },
    },
  };
});
