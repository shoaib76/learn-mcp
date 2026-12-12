/**
 * Applies the sign-in database migrations (migrations/*.sql) to one stage's D1.
 *
 *   npm run auth:migrate:local        the local copy that `npm run dev` uses
 *   npm run auth:migrate:staging      staging's D1 on Cloudflare
 *   npm run auth:migrate:production   production's D1 on Cloudflare
 *
 * `cf d1 migrations apply` takes the database ID, not its name, and writes to the REAL database
 * unless it gets --local (Wrangler did the opposite). This script picks both from stages.ts, so the
 * flag on the npm script is the only thing that decides where the SQL goes.
 */
import { cf } from "./cf.ts";
import { D1_ID, D1_NAME } from "./d1.ts";
import { isRemote, stage } from "./neon.ts";

if (D1_ID.startsWith("REPLACE-")) {
  console.error(`stages.ts has no D1 ID for ${stage} yet. Create ${D1_NAME} first and put its ID there.`);
  process.exit(1);
}
console.log(`Applying the sign-in migrations to ${D1_NAME} (${stage}${isRemote ? ", on Cloudflare" : ", local copy"})...`);
cf(["d1", "migrations", "apply", D1_ID, "--dir", "migrations", ...(isRemote ? [] : ["--local"])]);
