/**
 * Step 18: the three places this server runs, and the Cloudflare and Neon resources each one uses.
 *
 *   development  `npm run dev` on your computer. D1, KV, queues and Durable Objects are local
 *                simulations; the database is your Neon `step-19-dev` branch.
 *   staging      a real Worker on Cloudflare (learn-mcp-step-19-staging) where every release is
 *                tried first. Its own D1, KV, queues, Workflow, Hyperdrive and Neon branch.
 *   production   the real server your clients connect to (learn-mcp-step-19). Nothing is shared
 *                with staging, so a test on staging can never change a client's data.
 *
 * cloudflare.config.ts reads this file to build the Worker for each mode, and the scripts in
 * scripts/ read it to know which D1, Hyperdrive and Neon branch a command must touch. Keeping
 * the list in ONE file means the Worker and the scripts can never disagree.
 *
 * Step 19 note: step 19 creates NO staging resources. The free plan allows 10 Hyperdrive configs
 * and 10 D1 databases per account, and step 18's staging and production already use 4 and 2 of
 * them. So step 19 has development and production only; the staging IDs stay REPLACE-... and any
 * staging command refuses to run. Step 18 is where the staging-then-production release is shown.
 *
 * Nothing here is secret: IDs and names only. Passwords and keys stay in .dev.vars (on your
 * computer) and in Worker secrets (on Cloudflare).
 */

export type Stage = "development" | "staging" | "production";

export interface StageSettings {
  /** The Worker's name on Cloudflare. A different name means a separate Worker. */
  worker: string;
  /** The public address. Better Auth builds sign-in links from it, and tokens are made for `<url>/mcp`. */
  url: string;
  /** The sign-in database (D1). */
  d1: { name: string; id: string };
  /** The settings cache (Workers KV). */
  kvId: string;
  /** The two Hyperdrive configurations (shared database, dedicated database). */
  hyperdrive: { shared: string; enterprise: string };
  /** Queue and Workflow names. Each Worker needs its own: a queue has ONE consumer. */
  queues: { imports: string; importsDeadLetter: string; events: string };
  workflow: string;
  /** Rate limit namespace: any number, unique in the account. */
  rateLimitNamespace: string;
  /** The Neon branch, and the .dev.vars lines that hold its addresses. */
  neon: { branch: string; ownerVar: string; appVar: string };
}

const WORKER = "learn-mcp-step-19";
// Your workers.dev subdomain on the Cloudflare account this step deploys to (second account).
const SUBDOMAIN = "shoaib76-mcp";

export const STAGES: Record<Stage, StageSettings> = {
  development: {
    worker: `${WORKER}-dev`,
    url: "http://localhost:8787",
    // Local simulations only: `npm run dev` never touches these on Cloudflare.
    d1: { name: `${WORKER}-dev-auth`, id: "d0d0d0d0-1919-4919-8919-d0d0d0d0d019" },
    kvId: "local-dev-cache",
    hyperdrive: { shared: "local-dev-hyperdrive", enterprise: "local-dev-hyperdrive-enterprise" },
    queues: {
      imports: `${WORKER}-dev-order-imports`,
      importsDeadLetter: `${WORKER}-dev-order-imports-dlq`,
      events: `${WORKER}-dev-events`,
    },
    workflow: `${WORKER}-dev-sales-reports`,
    rateLimitNamespace: "3919",
    neon: { branch: "step-19-dev", ownerVar: "DATABASE_URL", appVar: "APP_DATABASE_URL" },
  },
  staging: {
    worker: `${WORKER}-staging`,
    url: `https://${WORKER}-staging.${SUBDOMAIN}.workers.dev`,
    d1: { name: `${WORKER}-staging-auth`, id: "REPLACE-staging-d1-id" },
    kvId: "REPLACE-staging-kv-id",
    hyperdrive: { shared: "REPLACE-staging-hyperdrive-id", enterprise: "REPLACE-staging-hyperdrive-enterprise-id" },
    queues: {
      imports: `${WORKER}-staging-order-imports`,
      importsDeadLetter: `${WORKER}-staging-order-imports-dlq`,
      events: `${WORKER}-staging-events`,
    },
    workflow: `${WORKER}-staging-sales-reports`,
    rateLimitNamespace: "2919",
    neon: { branch: "step-19-staging", ownerVar: "STAGING_DATABASE_URL", appVar: "APP_STAGING_DATABASE_URL" },
  },
  production: {
    worker: WORKER,
    url: `https://${WORKER}.${SUBDOMAIN}.workers.dev`,
    d1: { name: `${WORKER}-auth`, id: "d60d54ed-8350-4316-831e-aa7bd9b81921" },
    kvId: "146978e464884f18bbf8656c79a4ce21",
    hyperdrive: { shared: "a310c114f29042d29ba7d4a44f45e443", enterprise: "27acb756daf7451495fc51c87d251950" },
    queues: {
      imports: `${WORKER}-order-imports`,
      importsDeadLetter: `${WORKER}-order-imports-dlq`,
      events: `${WORKER}-events`,
    },
    workflow: `${WORKER}-sales-reports`,
    rateLimitNamespace: "1919",
    neon: { branch: "step-19", ownerVar: "DEPLOY_DATABASE_URL", appVar: "APP_DEPLOY_DATABASE_URL" },
  },
};

/**
 * The cf mode that builds PRODUCTION. Not the word "production" on purpose: `cf build` and
 * `cf deploy` use "production" when you give no --mode at all, so a forgotten flag would go
 * straight to your clients. With "live", a bare `npx cf deploy` is refused instead.
 */
export const PRODUCTION_MODE = "live";

/**
 * The stage for a `--mode`:
 *   "staging"                         -> staging
 *   "live"                            -> production
 *   "development", "test" or no mode  -> development (your computer, and the tests)
 * Anything else stops with an error, so a typo or a missing --mode never reaches Cloudflare.
 */
export function stageFromMode(mode: string | undefined): Stage {
  if (mode === "staging") return "staging";
  if (mode === PRODUCTION_MODE) return "production";
  if (mode === undefined || mode === "development" || mode === "test") return "development";
  throw new Error(
    `Unknown mode "${mode}". Use the npm scripts: npm run deploy:staging, or npm run deploy:production ` +
      `(cf --mode ${PRODUCTION_MODE}). A cf build or deploy without --mode means "production", which is refused on purpose.`,
  );
}

/**
 * The stage for a script: `--staging` or `--production` (or `--remote`, the old name for
 * production from steps 5 to 17). No flag means your computer.
 */
export function stageFromArgs(argv: readonly string[] = process.argv): Stage {
  const staging = argv.includes("--staging");
  const production = argv.includes("--production") || argv.includes("--remote");
  if (staging && production) {
    console.error("Pick ONE of --staging or --production.");
    process.exit(1);
  }
  return staging ? "staging" : production ? "production" : "development";
}
