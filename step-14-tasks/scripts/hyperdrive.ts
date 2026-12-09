/**
 * `npm run hyperdrive:create`: makes this step's TWO Hyperdrive configurations
 * on Cloudflare, one per tenant database, so you never type or paste a password:
 *
 *   learn-mcp-step-14             -> the shared database (neondb)             -> binding HYPERDRIVE
 *   learn-mcp-step-14-enterprise  -> the dedicated one (stockroom_enterprise) -> binding HYPERDRIVE_ENTERPRISE
 *
 * Each runs:
 *   wrangler hyperdrive create <name> --connection-string=<stockroom_app's address> --caching-disabled
 *
 * - The address is stockroom_app's, on the step-14 branch (made by
 *   npm run db:app-role:remote), so the deployed Worker can never skip row-level security.
 * - --caching-disabled turns Hyperdrive's query cache OFF (book lesson 19.9).
 *   The cache remembers a SELECT's answer by its SQL text and parameters. It
 *   does not see app.tenant_id, which our transaction sets separately, so a
 *   cached answer for one company could be handed to another company that
 *   sends the same query. It would also show an old answer right after a write.
 *
 * Copy each id it prints into wrangler.jsonc ("hyperdrive" -> the matching binding -> "id").
 *
 * Only one of them (for example after the first one already exists):
 *   npm run hyperdrive:create -- --only shared
 *   npm run hyperdrive:create -- --only enterprise
 * After a new stockroom_app password, update one with:
 *   npm run hyperdrive:create -- --update <id> --only shared
 */
import { spawnSync } from "node:child_process";
import { DEDICATED_DATABASES } from "../src/tenant-databases.ts";
import { devVar, onDatabase } from "./neon.ts";

const arg = (name: string) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const only = arg("--only");
const id = arg("--update");
if (process.argv.includes("--update") && (!id || !only)) {
  console.error("To update, give the id and which one, for example: npm run hyperdrive:create -- --update 0123abcd... --only shared");
  process.exit(1);
}

const shared = devVar("APP_DEPLOY_DATABASE_URL");
const configs = [
  { key: "shared", name: "learn-mcp-step-14", binding: "HYPERDRIVE", url: shared },
  ...Object.entries(DEDICATED_DATABASES).map(([binding, database]) => ({
    key: database.replace(/^stockroom_/, ""),
    name: `learn-mcp-step-14-${database.replace(/^stockroom_/, "")}`,
    binding,
    url: onDatabase(shared, database),
  })),
].filter((c) => !only || c.key === only);
if (configs.length === 0) {
  console.error(`--only must be one of: shared, ${Object.values(DEDICATED_DATABASES).map((d) => d.replace(/^stockroom_/, "")).join(", ")}`);
  process.exit(1);
}

for (const config of configs) {
  const args = id
    ? ["hyperdrive", "update", id, `--connection-string=${config.url}`, "--caching-disabled"]
    : ["hyperdrive", "create", config.name, `--connection-string=${config.url}`, "--caching-disabled"];
  console.log(`\n${id ? `Updating Hyperdrive ${id}` : `Creating Hyperdrive ${config.name}`} (caching off), for the binding ${config.binding}...`);
  // Wrangler is started with Node directly (no shell), so the address is passed as it is and never printed.
  const result = spawnSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", ...args], { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
