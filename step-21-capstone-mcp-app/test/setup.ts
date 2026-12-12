import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, vi } from "vitest";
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

/** The test database (see vitest.config.ts): like neondb on Neon. */
export type TestDb = "shared";

/**
 * Runs SQL on a test Postgres (PGlite, see vitest.config.ts) as its
 * superuser, which skips row-level security, like the owner role on Neon.
 * Tests use it to seed data and to look behind the tools' backs.
 */
export const testQueryIn = async (db: TestDb, sql: string, params: unknown[]): Promise<Record<string, unknown>[]> =>
  (await post("/query", { sql, params, db })) as Record<string, unknown>[];

/** The same, on the shared database. */
export const testQuery: Query = (sql, params) => testQueryIn("shared", sql, params);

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

/** The same transaction rules as src/db.ts, on one test Postgres. */
export function testDatabaseFor(db: TestDb): Database {
  return {
    async transaction(work, options = {}) {
      const { id } = (await post("/begin", { role, db })) as { id: string };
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
}

/** The shared test database. Also used directly by the data matrix. */
export const testDatabase: Database = testDatabaseFor("shared");

/** Which test database a Hyperdrive connection string points at: its database name (see vitest.config.ts). */
export function testDbFor(connectionString: string): TestDb {
  const name = new URL(connectionString).pathname.slice(1);
  if (name === "shared") return "shared";
  throw new Error(`no test database for "${name}"`);
}

// In tests, the Worker's databases (Hyperdrive + pg) are the test Postgres instead:
// Everything else in src/, the tenant router and forTenant included, runs exactly as in production.
vi.mock("../src/db", () => ({ openDatabase: (connectionString: string) => testDatabaseFor(testDbFor(connectionString)) }));

// The purchase-order Workflow (extra A) is started by tools. In most test files nobody waits for
// it, so its runs are kept from starting in the background: their database work would get in the
// way of the test that is running. test/purchase-orders.test.ts runs them for real.
export const workflowStarts = { enabled: false };
beforeEach(() => {
  workflowStarts.enabled = false;
  const create = env.PURCHASE_ORDERS.create.bind(env.PURCHASE_ORDERS);
  vi.spyOn(env.PURCHASE_ORDERS, "create").mockImplementation(async (options) =>
    workflowStarts.enabled ? create(options) : ({ id: options?.id ?? "test" } as never),
  );
  const get = env.PURCHASE_ORDERS.get.bind(env.PURCHASE_ORDERS);
  vi.spyOn(env.PURCHASE_ORDERS, "get").mockImplementation(async (id) =>
    workflowStarts.enabled ? get(id) : ({ id, sendEvent: async () => undefined } as never),
  );
});
