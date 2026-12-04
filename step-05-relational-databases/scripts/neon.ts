/**
 * Shared by the db:* scripts: opens a connection to your Neon branch from Node.js.
 *
 * The connection string is read from .dev.vars (never committed, never pasted in chat):
 *   DATABASE_URL         your Neon `dev` branch, used by `npm run dev` and the plain scripts
 *   DEPLOY_DATABASE_URL  your Neon `step-05` branch, used by the deployed Worker,
 *                        picked when you add --remote to a script
 */
import { existsSync } from "node:fs";
import { Pool, neonConfig } from "@neondatabase/serverless";
import type { MigrationDb } from "./migrations.ts";

// Node.js 22 and later have WebSocket built in; the Neon driver talks to Neon over it.
neonConfig.webSocketConstructor = WebSocket;

export const isRemote = process.argv.includes("--remote");

/** Which branch the script is about to touch, for the log. */
export const targetName = isRemote ? "step-05 branch (DEPLOY_DATABASE_URL)" : "dev branch (DATABASE_URL)";

function connectionString(): string {
  if (existsSync(".dev.vars")) process.loadEnvFile(".dev.vars");
  const name = isRemote ? "DEPLOY_DATABASE_URL" : "DATABASE_URL";
  const value = process.env[name];
  if (!value || !value.startsWith("postgres")) {
    console.error(`${name} is missing from .dev.vars. Copy it from the Neon console (Connect button) into .dev.vars. See .dev.vars.example.`);
    process.exit(1);
  }
  return value;
}

/** Opens one connection, runs `work` with it, and always closes it again. */
export async function withNeon<T>(work: (db: MigrationDb & { raw(sql: string): Promise<unknown> }) => Promise<T>): Promise<T> {
  const pool = new Pool({ connectionString: connectionString() });
  const client = await pool.connect();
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
    client.release();
    await pool.end();
  }
}
