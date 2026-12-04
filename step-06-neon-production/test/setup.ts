import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import type { Database, Query } from "../src/db";

// Create Better Auth's tables in the test D1 before any test runs.
// Applying twice is safe: already-applied migrations are skipped.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

async function post(path: string, body: unknown): Promise<unknown> {
  const response = await env.TEST_PG.fetch(`http://test-pg${path}`, { method: "POST", body: JSON.stringify(body) });
  const data = (await response.json()) as unknown;
  if (!response.ok) {
    const e = data as { error: string; code?: string };
    throw Object.assign(new Error(e.error), { code: e.code });
  }
  return data;
}

/**
 * Runs SQL on the test Postgres (PGlite, see vitest.config.ts) as its
 * superuser, which skips row-level security, like the owner role on Neon.
 * Tests use it to seed data and to look behind the tools' backs.
 */
export const testQuery: Query = async (sql, params) => (await post("/query", { sql, params })) as Record<string, unknown>[];

/**
 * Which role the WORKER's transactions run as in the tests:
 *   "stockroom_app"  as in production: row-level security applies (the default)
 *   "owner"          RLS skipped, so only the code's own `WHERE org_id = $1` keeps companies apart
 *   "seed_tester"    a made-up owner WITHOUT BYPASSRLS, for test/seed.test.ts
 * The data matrix runs every tool both ways, to prove each guard works on its own.
 */
export type TestRole = "stockroom_app" | "owner" | "seed_tester";
let role: TestRole = "stockroom_app";
export function setWorkerRole(next: TestRole): void {
  role = next;
}

/** The same transaction rules as src/db.ts, on the test Postgres. Also used directly by the data matrix. */
export const testDatabase: Database = {
  async transaction(work, options = {}) {
    const { id } = (await post("/begin", { role })) as { id: string };
    const query: Query = async (sql, params) => (await post(`/tx/${id}`, { sql, params })) as Record<string, unknown>[];
    let commit = false;
    try {
      if (options.readOnly) await query("SET TRANSACTION READ ONLY", []);
      const result = await work(query);
      commit = true;
      return result;
    } finally {
      await post(`/end/${id}`, { commit });
    }
  },
};

// In tests, the Worker's database (Hyperdrive + pg) is the test Postgres instead.
// Everything else in src/, forTenant included, runs exactly as in production.
vi.mock("../src/db", () => ({ openDatabase: () => testDatabase }));
