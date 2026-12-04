/**
 * `npm run hyperdrive:create`: makes this step's Hyperdrive configuration on
 * Cloudflare, so you never have to type or paste the database password.
 *
 * It runs:
 *   wrangler hyperdrive create learn-mcp-step-06 --connection-string=<APP_DEPLOY_DATABASE_URL> --caching-disabled
 *
 * - The connection string is stockroom_app's, on the step-06 branch (made by
 *   npm run db:app-role:remote), so the deployed Worker can never skip row-level security.
 * - --caching-disabled turns Hyperdrive's query cache OFF (book lesson 19.9).
 *   The cache remembers a SELECT's answer by its SQL text and parameters. It
 *   does not see app.tenant_id, which our transaction sets separately, so a
 *   cached answer for one company could be handed to another company that
 *   sends the same query. It would also show an old answer right after
 *   create_order. Business data is always read fresh.
 *
 * Copy the id it prints into wrangler.jsonc ("hyperdrive" -> "id").
 * If you later make a new stockroom_app password, update it with:
 *   npm run hyperdrive:create -- --update <id>
 */
import { spawnSync } from "node:child_process";
import { devVar } from "./neon.ts";

const connection = devVar("APP_DEPLOY_DATABASE_URL");
const updateIndex = process.argv.indexOf("--update");
const id = updateIndex >= 0 ? process.argv[updateIndex + 1] : undefined;
if (updateIndex >= 0 && !id) {
  console.error("Give the Hyperdrive id after --update, for example: npm run hyperdrive:create -- --update 0123abcd...");
  process.exit(1);
}

const args = id
  ? ["hyperdrive", "update", id, `--connection-string=${connection}`, "--caching-disabled"]
  : ["hyperdrive", "create", "learn-mcp-step-06", `--connection-string=${connection}`, "--caching-disabled"];

console.log(id ? `Updating Hyperdrive ${id} (caching off)...` : "Creating Hyperdrive learn-mcp-step-06 (caching off)...");
// Wrangler is started with Node directly (no shell), so the string is passed as it is.
const result = spawnSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", ...args], { stdio: "inherit" });
process.exit(result.status ?? 1);
