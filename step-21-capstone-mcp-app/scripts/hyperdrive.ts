/**
 * Makes one stage's Hyperdrive configuration on Cloudflare (for the binding HYPERDRIVE), so you
 * never type or paste a password:
 *
 *   npm run hyperdrive:create:staging      learn-mcp-step-21-staging  from APP_STAGING_DATABASE_URL
 *   npm run hyperdrive:create:production   learn-mcp-step-21          from APP_DEPLOY_DATABASE_URL
 *
 * - The address is stockroom_app's, on that stage's Neon branch (made by npm run db:app-role:<stage>),
 *   so the deployed Worker can never skip row-level security.
 * - Caching is OFF (book lesson 19.9). The cache remembers a SELECT's answer by its SQL text and
 *   parameters. It does not see app.tenant_id, which our transaction sets separately, so a cached
 *   answer for one company could be handed to another company that sends the same query.
 *
 * Copy the id it prints into stages.ts (that stage -> hyperdrive).
 *
 * After a new stockroom_app password, update it:
 *                              npm run hyperdrive:create:staging -- --update <id> --only shared
 *
 * The request holds the password, so it goes to cf as one JSON argument, with no shell, and is never
 * printed. Run it in your own terminal.
 */
import { DEDICATED_DATABASES } from "../src/tenant-databases.ts";
import { cf } from "./cf.ts";
import { devVar, onDatabase, settings, stage } from "./neon.ts";

if (stage === "development") {
  console.error("Say which stage: npm run hyperdrive:create:staging or npm run hyperdrive:create:production");
  process.exit(1);
}

const arg = (name: string) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const only = arg("--only");
const id = arg("--update");
if (process.argv.includes("--update") && (!id || !only)) {
  console.error("To update, give the id and which one, for example: npm run hyperdrive:create:staging -- --update 0123abcd... --only shared");
  process.exit(1);
}

const shared = devVar(settings.neon.appVar);
const configs = [
  { key: "shared", name: settings.worker, binding: "HYPERDRIVE", url: shared },
  ...(Object.entries(DEDICATED_DATABASES) as [string, string][]).map(([binding, database]) => ({
    key: database.replace(/^stockroom_/, ""),
    name: `${settings.worker}-${database.replace(/^stockroom_/, "")}`,
    binding,
    url: onDatabase(shared, database),
  })),
].filter((c) => !only || c.key === only);
if (configs.length === 0) {
  console.error(`--only must be one of: shared, ${(Object.values(DEDICATED_DATABASES) as string[]).map((d) => d.replace(/^stockroom_/, "")).join(", ")}`);
  process.exit(1);
}

for (const config of configs) {
  const url = new URL(config.url);
  const origin = {
    scheme: "postgresql",
    host: url.hostname,
    port: Number(url.port || 5432),
    database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
  const body = JSON.stringify({ name: config.name, origin, caching: { disabled: true } });
  console.log(`\n${id ? `Updating Hyperdrive ${id}` : `Creating Hyperdrive ${config.name}`} (${stage}, caching off), for the binding ${config.binding}...`);
  cf(id ? ["hyperdrive", "edit", id, "--body", body] : ["hyperdrive", "create", "--body", body]);
}
console.log(`\nCopy each "id" above into stages.ts, under ${stage} -> hyperdrive.`);
