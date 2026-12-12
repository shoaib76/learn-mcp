/**
 * Runs the Cloudflare CLI (`cf`, from node_modules) from a script. Step 18 replaces Wrangler with it.
 *
 * cf is started with Node directly (no shell), so each argument is passed as it is: nothing in an
 * argument (an email, an address with a password) can be read as an extra command, and it works the
 * same in cmd and PowerShell. Telemetry is off.
 */
import { execFileSync, spawnSync, type StdioOptions } from "node:child_process";

const CF = "node_modules/cf/bin/cf";
const env = { ...process.env, CF_SEND_TELEMETRY: "false" };

/** Runs cf and shows its output as it goes. Stops the script if cf fails. */
export function cf(args: string[], stdio: StdioOptions = "inherit"): void {
  const result = spawnSync(process.execPath, [CF, ...args], { stdio, env });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

/** Runs cf and returns what it printed (stdout), for commands whose JSON answer we read. */
export function cfOutput(args: string[]): string {
  return execFileSync(process.execPath, [CF, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], env });
}
