/**
 * Shared by the db:* scripts: opens a connection to your Neon branch from Node.js,
 * as the OWNER role (neondb_owner), the role that runs migrations.
 *
 * The connection strings are read from .dev.vars (never committed, never pasted in chat):
 *   DATABASE_URL         the owner, on your Neon `step-06-dev` branch (npm run dev and the plain scripts)
 *   DEPLOY_DATABASE_URL  the owner, on your Neon `step-06` branch (the deployed Worker's data),
 *                        picked when you add --remote to a script
 *
 * The Worker itself never uses these: it connects as stockroom_app, through Hyperdrive.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import type { MigrationDb } from "./migrations.ts";

export const isRemote = process.argv.includes("--remote");

/** Which branch the script is about to touch, for the log. */
export const targetName = isRemote ? "step-06 branch (DEPLOY_DATABASE_URL)" : "step-06-dev branch (DATABASE_URL)";

/** Reads one value from .dev.vars, or stops with a clear message if it is missing. */
export function devVar(name: string): string {
  if (existsSync(".dev.vars")) process.loadEnvFile(".dev.vars");
  const value = process.env[name];
  if (!value || !value.startsWith("postgres")) {
    console.error(`${name} is missing from .dev.vars. See .dev.vars.example for what goes there.`);
    process.exit(1);
  }
  return value;
}

/** Writes NAME=value into .dev.vars, replacing the old line, without printing the value. */
export function saveDevVar(name: string, value: string): void {
  const text = existsSync(".dev.vars") ? readFileSync(".dev.vars", "utf8") : "";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const index = lines.findIndex((line) => line.startsWith(`${name}=`));
  if (index >= 0) lines[index] = `${name}=${value}`;
  else lines.splice(lines.at(-1) === "" ? lines.length - 1 : lines.length, 0, `${name}=${value}`);
  writeFileSync(".dev.vars", lines.join(eol));
  delete process.env[name];
}

/**
 * Neon's strings say sslmode=require. The pg driver treats that as
 * "verify-full" (check the certificate and the host name) and prints a long
 * warning about it, so we ask for verify-full by name: the same safety, no warning.
 */
export function forNode(connectionString: string): string {
  const url = new URL(connectionString);
  if (url.searchParams.get("sslmode") === "require") url.searchParams.set("sslmode", "verify-full");
  return url.toString();
}

/** Opens one connection as `connectionString`, runs `work` with it, and always closes it again. */
export async function withConnection<T>(
  connectionString: string,
  work: (db: MigrationDb & { raw(sql: string): Promise<unknown> }) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({ connectionString: forNode(connectionString) });
  await client.connect();
  try {
    return await work({
      exec: async (sql) => {
        await client.query(sql);
      },
      query: async <R>(sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows as R[],
      // The full result (or list of results, one per statement), for run-sql.ts.
      raw: (sql) => client.query(sql),
    });
  } finally {
    await client.end();
  }
}

/** The owner connection for this run: step-06-dev, or step-06 with --remote. */
export function withNeon<T>(work: Parameters<typeof withConnection<T>>[1]): Promise<T> {
  return withConnection(devVar(isRemote ? "DEPLOY_DATABASE_URL" : "DATABASE_URL"), work);
}
