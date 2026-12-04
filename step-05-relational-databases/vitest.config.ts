import { PGlite } from "@electric-sql/pglite";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { applyMigrations } from "./scripts/migrations.ts";

// Runs the tests inside the real Workers runtime (workerd), using this step's wrangler config.
export default defineConfig(async () => {
  // Read the SQL in migrations/ here (in Node.js), so test/setup.ts can apply it to the test D1.
  const migrations = await readD1Migrations("./migrations");

  // A real Postgres for the tests: PGlite runs Postgres in memory, inside Node.js,
  // so tests never touch your Neon branches. It gets the SAME migrations as Neon.
  // (PGlite cannot run inside workerd itself, so the Worker reaches it through
  // the TEST_PG binding below, and test/setup.ts points src/db.ts at it.)
  let database: Promise<PGlite> | undefined;
  const testDatabase = () =>
    (database ??= (async () => {
      const pg = await PGlite.create();
      await applyMigrations({
        exec: async (sql) => {
          await pg.exec(sql);
        },
        query: async <T>(sql: string, params: unknown[] = []) => (await pg.query<T>(sql, params)).rows,
      });
      return pg;
    })());

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // Test-only values. They replace .dev.vars, so tests never need your real secrets.
          bindings: {
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            DATABASE_URL: "postgresql://not-used-in-tests@localhost/test",
            TEST_MIGRATIONS: migrations,
          },
          // POST { sql, params } -> the rows, as JSON. Runs here in Node.js, not in workerd.
          serviceBindings: {
            TEST_PG: async (request) => {
              const { sql, params } = (await request.json()) as { sql: string; params: unknown[] };
              try {
                const pg = await testDatabase();
                return Response.json((await pg.query(sql, params)).rows);
              } catch (error) {
                const e = error as { message?: string; code?: string };
                return Response.json({ error: e.message ?? String(error), code: e.code }, { status: 500 });
              }
            },
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/setup.ts"] },
  };
});
