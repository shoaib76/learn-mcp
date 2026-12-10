/**
 * Runs one SQL statement on this step's sign-in database (D1) through
 * Wrangler and returns its rows. Local (the database `npm run dev` uses) by
 * default, or the real one on Cloudflare with --remote.
 *
 * Wrangler is started with Node directly (no shell), so each argument is
 * passed as it is and nothing in it can be read as an extra command.
 */
import { execFileSync } from "node:child_process";
import { isRemote } from "./neon.ts";

export const D1_NAME = "learn-mcp-step-17-auth";

export function d1Query<T>(sql: string): T[] {
  const output = execFileSync(
    process.execPath,
    ["node_modules/wrangler/bin/wrangler.js", "d1", "execute", D1_NAME, isRemote ? "--remote" : "--local", "--json", "--command", sql],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  return (JSON.parse(output) as { results: T[] }[])[0]?.results ?? [];
}

/** Emails go into SQL text for D1 here, so allow only plain email characters. */
export function checkedEmail(value: string | undefined): string {
  if (!value || !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(value)) {
    console.error("Give the email you signed up with, for example: john@example.com");
    process.exit(1);
  }
  return value.toLowerCase();
}
