/**
 * `npm run dev`: starts the Worker on your computer (wrangler dev), with the
 * HYPERDRIVE binding pointed at your step-06-dev branch, as stockroom_app.
 *
 * On your computer there is no real Hyperdrive: wrangler connects straight to
 * the database in the string below. Wrangler reads that string from an
 * environment variable named CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>.
 * This script copies it there from APP_DATABASE_URL in .dev.vars, so the
 * password stays in .dev.vars and never in wrangler.jsonc. It works the same
 * in cmd and PowerShell.
 */
import { spawn } from "node:child_process";
import { devVar } from "./neon.ts";

const env = { ...process.env, CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: devVar("APP_DATABASE_URL") };

// Start wrangler with Node directly (no shell), and pass on any extra arguments.
const child = spawn(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "dev", ...process.argv.slice(2)], { stdio: "inherit", env });
child.on("exit", (code) => process.exit(code ?? 0));
