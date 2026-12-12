/**
 * The three places Stockroom Inventory runs, and the Cloudflare and Neon resources each one uses.
 *
 *   development  `npm run dev` on your computer. D1 and the Durable Objects are local simulations;
 *                the database is the `dev` branch of the Neon project stockroom-inventory.
 *   staging      a real Worker on Cloudflare (learn-mcp-step-21-staging) where every release is
 *                tried first. Its own D1, Workflow, Hyperdrive and Neon branch (`staging`).
 *   production   the real server clients connect to (learn-mcp-step-21), on Neon's `production`
 *                branch. Nothing is shared with staging, so a test there never changes client data.
 *
 * cloudflare.config.ts reads this file to build the Worker for each mode, and the scripts read it
 * to know which D1, Hyperdrive and Neon branch a command must touch. One list, so they never disagree.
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
  /** The Hyperdrive configuration (warm connections to Neon, caching off). */
  hyperdrive: string;
  /** The purchase-order Workflow's name. Each Worker needs its own, so runs never mix. */
  workflow: string;
  /** Rate limit namespace: any number, unique in the account. */
  rateLimitNamespace: string;
  /** The Neon branch, and the .dev.vars lines that hold its addresses. */
  neon: { branch: string; ownerVar: string; appVar: string };
}

const WORKER = "learn-mcp-step-21";
// Your workers.dev subdomain on the Cloudflare account this step deploys to (second account).
const SUBDOMAIN = "shoaib76-mcp";

export const STAGES: Record<Stage, StageSettings> = {
  development: {
    worker: `${WORKER}-dev`,
    url: "http://localhost:8787",
    // Local simulations only: `npm run dev` never touches these on Cloudflare.
    d1: { name: `${WORKER}-dev-auth`, id: "d0d0d0d0-2121-4021-8021-d0d0d0d0d021" },
    hyperdrive: "local-dev-hyperdrive",
    workflow: `${WORKER}-dev-purchase-orders`,
    rateLimitNamespace: "3921",
    neon: { branch: "dev", ownerVar: "DATABASE_URL", appVar: "APP_DATABASE_URL" },
  },
  staging: {
    worker: `${WORKER}-staging`,
    url: `https://${WORKER}-staging.${SUBDOMAIN}.workers.dev`,
    d1: { name: `${WORKER}-staging-auth`, id: "0e53d2a9-2639-4d74-8368-d394ba63f374" },
    hyperdrive: "06dd86efe4834313becf7df0c0a0e58e",
    workflow: `${WORKER}-staging-purchase-orders`,
    rateLimitNamespace: "2921",
    neon: { branch: "staging", ownerVar: "STAGING_DATABASE_URL", appVar: "APP_STAGING_DATABASE_URL" },
  },
  production: {
    worker: WORKER,
    url: `https://${WORKER}.${SUBDOMAIN}.workers.dev`,
    d1: { name: `${WORKER}-auth`, id: "8ac76680-e357-4616-ac50-7e7e00778da3" },
    hyperdrive: "9713dc921cd24c75acf6ff1978bfa57e",
    workflow: `${WORKER}-purchase-orders`,
    rateLimitNamespace: "1921",
    neon: { branch: "production", ownerVar: "DEPLOY_DATABASE_URL", appVar: "APP_DEPLOY_DATABASE_URL" },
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
 * production). No flag means your computer.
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
