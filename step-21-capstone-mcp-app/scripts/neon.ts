/**
 * Shared by the db:* scripts: opens a connection to your Neon branch from Node.js,
 * as the OWNER role (neondb_owner), the role that runs migrations.
 *
 * The connection strings are read from .dev.vars (never committed, never pasted in chat).
 * Step 18: one per stage (stages.ts), picked by a flag on the script:
 *   DATABASE_URL          the owner, on your Neon `step-21-dev` branch      (no flag: npm run dev)
 *   STAGING_DATABASE_URL  the owner, on your Neon `step-21-staging` branch  (--staging)
 *   DEPLOY_DATABASE_URL   the owner, on your Neon `step-21` branch          (--production, or --remote)
 *
 * The Worker itself never uses these: it connects as stockroom_app, through Hyperdrive.
 *
 * New in step 7: each branch holds MORE THAN ONE database. The address in
 * .dev.vars points at the shared one (neondb); each dedicated company's
 * database (src/tenant-databases.ts) sits on the same branch, under its own
 * name. onDatabase() swaps the database name in an address.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { DEDICATED_DATABASES } from "../src/tenant-databases.ts";
import { STAGES, stageFromArgs } from "../stages.ts";
import type { MigrationDb } from "./migrations.ts";

/** Which stage this run is for: development (no flag), staging (--staging) or production (--production). */
export const stage = stageFromArgs();
export const settings = STAGES[stage];
/** True for staging and production: the real resources on Cloudflare, not the local copies. */
export const isRemote = stage !== "development";

/** Which branch the script is about to touch, for the log. */
export const targetName = `${stage}: Neon ${settings.neon.branch} branch (${settings.neon.ownerVar})`;

/** The flag that picks this stage, to repeat in "next, run ..." hints. */
export const stageFlag = stage === "development" ? "" : ` --${stage}`;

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

/** The owner's address for this run's stage. */
export function ownerUrl(): string {
  return devVar(settings.neon.ownerVar);
}

/** The owner connection to the SHARED database for this run's stage. */
export function withNeon<T>(work: Parameters<typeof withConnection<T>>[1]): Promise<T> {
  return withConnection(ownerUrl(), work);
}

/** The same address, pointing at another database on the same branch. */
export function onDatabase(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
}

/** Every tenant database on this branch: the shared one first, then each dedicated one. */
export function tenantDatabases(): { label: string; database: string; url: string }[] {
  const shared = ownerUrl();
  const sharedName = new URL(shared).pathname.slice(1);
  return [
    { label: `shared (${sharedName})`, database: sharedName, url: shared },
    ...(Object.entries(DEDICATED_DATABASES) as [string, string][]).map(([binding, database]) => ({
      label: `dedicated (${database}, binding ${binding})`,
      database,
      url: onDatabase(shared, database),
    })),
  ];
}

/** Makes a database on this branch if it is not there yet. Returns true if it was made. */
export async function createDatabaseIfMissing(database: string): Promise<boolean> {
  // A database name cannot be a $1 parameter in CREATE DATABASE, so it goes in
  // the SQL text. That is safe: the names come from src/tenant-databases.ts,
  // and we allow only lowercase letters, digits and _.
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(database)) throw new Error(`Not a safe database name: ${database}`);
  return withNeon(async (db) => {
    const [found] = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_database WHERE datname = $1", [database]);
    if (found?.n) return false;
    await db.exec(`CREATE DATABASE ${database}`);
    return true;
  });
}
