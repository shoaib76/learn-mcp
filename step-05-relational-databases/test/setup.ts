import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import type { Query } from "../src/db";

// Create Better Auth's tables in the test D1 before any test runs.
// Applying twice is safe: already-applied migrations are skipped.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

/** Runs SQL on the test Postgres (PGlite, see vitest.config.ts). Tests use it to seed data too. */
export const testQuery: Query = async (sql, params) => {
  const response = await env.TEST_PG.fetch("http://test-pg/query", { method: "POST", body: JSON.stringify({ sql, params }) });
  const data = (await response.json()) as Record<string, unknown>[] | { error: string; code?: string };
  if (!Array.isArray(data)) throw Object.assign(new Error(data.error), { code: data.code });
  return data;
};

// In tests, the Worker's Neon connection talks to the test Postgres instead.
// Everything else in src/ runs exactly as it does in production.
vi.mock("../src/db", () => ({ connect: () => testQuery }));
