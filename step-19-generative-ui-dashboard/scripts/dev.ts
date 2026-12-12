/**
 * `npm run dev`: builds the widgets, then starts the Worker on your computer (`cf dev`, mode
 * "development") at http://localhost:8787, with BOTH Hyperdrive bindings pointed at your
 * step-19-dev branch, as stockroom_app:
 *
 *   HYPERDRIVE             -> the shared database (neondb)
 *   HYPERDRIVE_ENTERPRISE  -> the dedicated database (stockroom_enterprise)
 *
 * On your computer there is no real Hyperdrive: the Worker connects straight to the database in
 * each string. cloudflare.config.ts reads them from environment variables named
 * CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>. This script copies them there from
 * APP_DATABASE_URL in .dev.vars, so the password stays in .dev.vars and never in a committed file.
 * It works the same in cmd and PowerShell.
 */
import { spawn } from "node:child_process";
import { DEDICATED_DATABASES, SHARED_BINDING } from "../src/tenant-databases.ts";
import { devVar, onDatabase } from "./neon.ts";

const shared = devVar("APP_DATABASE_URL");
const env: NodeJS.ProcessEnv = { ...process.env, CF_SEND_TELEMETRY: "false", [`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${SHARED_BINDING}`]: shared };
for (const [binding, database] of Object.entries(DEDICATED_DATABASES)) {
  env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`] = onDatabase(shared, database);
}

// The widgets are imported by the Worker (src/widgets.ts), so they must exist first.
// (Wrangler used to run this for us; Vite does not run other build commands.)
const build = spawn(process.execPath, ["scripts/build-widgets.ts"], { stdio: "inherit" });
build.on("exit", (code) => {
  if (code !== 0) process.exit(code ?? 1);
  // Start cf with Node directly (no shell), and pass on any extra arguments.
  const child = spawn(process.execPath, ["node_modules/cf/bin/cf", "dev", "--mode", "development", ...process.argv.slice(2)], { stdio: "inherit", env });
  child.on("exit", (devCode) => process.exit(devCode ?? 0));
});
