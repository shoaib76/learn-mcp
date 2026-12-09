/**
 * `npm run dev`: starts the Worker on your computer (wrangler dev), with BOTH
 * Hyperdrive bindings pointed at your step-12-dev branch, as stockroom_app:
 *
 *   HYPERDRIVE             -> the shared database (neondb)
 *   HYPERDRIVE_ENTERPRISE  -> the dedicated database (stockroom_enterprise)
 *
 * On your computer there is no real Hyperdrive: wrangler connects straight to
 * the database in each string. Wrangler reads them from environment variables
 * named CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>. This script
 * copies them there from APP_DATABASE_URL in .dev.vars, so the password stays
 * in .dev.vars and never in wrangler.jsonc. It works the same in cmd and PowerShell.
 */
import { spawn } from "node:child_process";
import { DEDICATED_DATABASES, SHARED_BINDING } from "../src/tenant-databases.ts";
import { devVar, onDatabase } from "./neon.ts";

const shared = devVar("APP_DATABASE_URL");
const env: NodeJS.ProcessEnv = { ...process.env, [`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${SHARED_BINDING}`]: shared };
for (const [binding, database] of Object.entries(DEDICATED_DATABASES)) {
  env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`] = onDatabase(shared, database);
}

// Start wrangler with Node directly (no shell), and pass on any extra arguments.
const child = spawn(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "dev", ...process.argv.slice(2)], { stdio: "inherit", env });
child.on("exit", (code) => process.exit(code ?? 0));
