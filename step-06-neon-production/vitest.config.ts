import { PGlite } from "@electric-sql/pglite";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { applyMigrations } from "./scripts/migrations.ts";

// Runs the tests inside the real Workers runtime (workerd), using this step's wrangler config.
export default defineConfig(async () => {
  // Read the SQL in migrations/ here (in Node.js), so test/setup.ts can apply it to the test D1.
  const migrations = await readD1Migrations("./migrations");

  // The Worker's HYPERDRIVE binding needs some database address to start. The
  // tests never connect to it: test/setup.ts sends the Worker's queries to
  // TEST_PG (below) instead. Nothing real is at this address.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = "postgres://not-used-in-tests:x@127.0.0.1:1/test";

  // A real Postgres for the tests: PGlite runs Postgres in memory, inside Node.js,
  // so tests never touch your Neon branches. It gets the SAME migrations as Neon,
  // including 0006 (the stockroom_app role and row-level security).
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

  // PGlite is ONE connection, like one connection in Hyperdrive's pool. A
  // transaction holds it from BEGIN to COMMIT, so the next one must wait:
  // this queue lets one transaction (or one single query) run at a time.
  let queue: Promise<unknown> = Promise.resolve();
  const open = new Map<string, () => void>();
  const takeTurn = (): Promise<() => void> => {
    let release!: () => void;
    const turn = new Promise<void>((resolve) => (release = resolve));
    const ready = queue.then(() => release);
    queue = queue.then(() => turn);
    return ready;
  };

  const run = async (pg: PGlite, sql: string, params: unknown[]) => Response.json((await pg.query(sql, params)).rows);

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // Test-only values. They replace .dev.vars, so tests never need your real secrets.
          bindings: {
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            TEST_MIGRATIONS: migrations,
          },
          serviceBindings: {
            // POST /query        { sql, params }      one query on its own turn
            // POST /begin        { role }             BEGIN (as `role`, if given) -> { id }
            // POST /tx/<id>      { sql, params }      a query inside that transaction
            // POST /end/<id>     { commit }           COMMIT or ROLLBACK, and free the connection
            // Runs here in Node.js, not in workerd.
            TEST_PG: async (request) => {
              const path = new URL(request.url).pathname;
              const body = (await request.json()) as { sql: string; params: unknown[]; role?: string; commit?: boolean };
              try {
                const pg = await testDatabase();
                if (path === "/query") {
                  const release = await takeTurn();
                  try {
                    return await run(pg, body.sql, body.params);
                  } finally {
                    release();
                  }
                }
                if (path === "/begin") {
                  const release = await takeTurn();
                  const id = crypto.randomUUID();
                  open.set(id, release);
                  await pg.exec("BEGIN");
                  // On Neon the Worker LOGS IN as stockroom_app. PGlite has one
                  // user, a superuser (who skips RLS), so we switch role instead.
                  // The role name comes from test code only, never from a request
                  // the Worker received, and is checked against a fixed list.
                  if (body.role === "stockroom_app" || body.role === "seed_tester") await pg.exec(`SET LOCAL ROLE ${body.role}`);
                  return Response.json({ id });
                }
                const [, kind, id = ""] = path.split("/");
                if (!open.has(id)) return Response.json({ error: `no open transaction ${id}` }, { status: 500 });
                if (kind === "tx") return await run(pg, body.sql, body.params);
                if (kind === "end") {
                  const release = open.get(id)!;
                  open.delete(id);
                  try {
                    await pg.exec(body.commit ? "COMMIT" : "ROLLBACK");
                  } finally {
                    release();
                  }
                  return Response.json({ ok: true });
                }
                return Response.json({ error: `unknown path ${path}` }, { status: 404 });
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
