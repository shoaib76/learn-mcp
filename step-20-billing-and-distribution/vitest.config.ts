import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { applyMigrations } from "./scripts/migrations.ts";
import { textModules } from "./scripts/text-modules.ts";

// Runs the tests inside the real Workers runtime (workerd), using this step's cloudflare.config.ts
// (in mode "test", which stages.ts treats as development: nothing on Cloudflare is touched).
export default defineConfig(async () => {
  // Read the SQL in migrations/ here (in Node.js), so test/setup.ts can apply it to the test D1.
  const migrations = await readD1Migrations("./migrations");

  // The Worker's Hyperdrive bindings need some database address to start. The
  // tests never connect to them: test/setup.ts sends the Worker's queries to
  // TEST_PG (below) instead, picking the test database by the name at the end
  // of the address. Nothing real is at these addresses.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = "postgres://not-used-in-tests:x@127.0.0.1:1/shared";
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = "postgres://not-used-in-tests:x@127.0.0.1:1/enterprise";

  // Real Postgres for the tests: PGlite runs Postgres in memory, inside Node.js,
  // so tests never touch your Neon branches. TWO separate databases, like on
  // Neon: "shared" (most companies) and "enterprise" (one dedicated company).
  // Each gets the SAME migrations as Neon, including row-level security.
  // (PGlite cannot run inside workerd itself, so the Worker reaches them through
  // the TEST_PG binding below, and test/setup.ts points src/db.ts at it.)
  const DATABASES = ["shared", "enterprise"] as const;
  type DatabaseName = (typeof DATABASES)[number];
  const databases = new Map<DatabaseName, Promise<PGlite>>();
  const testDatabase = (name: DatabaseName) => {
    let database = databases.get(name);
    if (!database) {
      database = (async () => {
        const pg = await PGlite.create({ extensions: { vector } });
        await applyMigrations({
          exec: async (sql) => {
            await pg.exec(sql);
          },
          query: async <T>(sql: string, params: unknown[] = []) => (await pg.query<T>(sql, params)).rows,
        });
        return pg;
      })();
      databases.set(name, database);
    }
    return database;
  };

  // Each PGlite is ONE connection, like one connection in Hyperdrive's pool. A
  // transaction holds it from BEGIN to COMMIT, so the next one must wait:
  // this queue lets one transaction (or one single query) run at a time.
  // (One queue for both databases: simpler, and the tests never need two at once.)
  let queue: Promise<unknown> = Promise.resolve();
  const open = new Map<string, { release: () => void; pg: PGlite }>();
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
      // .md and .html imports become strings, as in vite.config.ts.
      textModules(),
      cloudflareTest({
        config: true,
        // Never call the real Workers AI from a test: no network, no Cloudflare login, no cost.
        remoteBindings: false,
        miniflare: {
          // Test-only values. They replace .dev.vars, so tests never need your real secrets.
          bindings: {
            BETTER_AUTH_URL: "http://localhost",
            EMBEDDINGS: "test",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            CONFIRM_KEY: "test-only-confirm-key-not-used-anywhere-else-0123456789",
            // Step 20: fake Stripe test values. Stripe itself is never called: FAKE_STRIPE answers.
            STRIPE_SECRET_KEY: "sk_test_only-for-tests",
            STRIPE_WEBHOOK_SECRET: "whsec_test-only-webhook-secret",
            TEST_MIGRATIONS: migrations,
          },
          serviceBindings: {
            // Step 20: answers the two Stripe API calls the server makes (src/stripe.ts).
            FAKE_STRIPE: async (request) => {
              const url = new URL(request.url);
              if (url.pathname === "/v1/prices") {
                const key = url.searchParams.get("lookup_keys[]") ?? "";
                return Response.json({ data: [{ id: `price_test_${key}` }] });
              }
              if (url.pathname === "/v1/checkout/sessions") {
                const id = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
                return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
              }
              return Response.json({ error: { type: "invalid_request_error" } }, { status: 404 });
            },
            // Every body may name the database: { db: "shared" | "enterprise" } (default "shared").
            // POST /query        { sql, params }      one query on its own turn
            // POST /begin        { role }             BEGIN (as `role`, if given) -> { id }
            // POST /tx/<id>      { sql, params }      a query inside that transaction
            // POST /end/<id>     { commit }           COMMIT or ROLLBACK, and free the connection
            // Runs here in Node.js, not in workerd.
            TEST_PG: async (request) => {
              const path = new URL(request.url).pathname;
              const body = (await request.json()) as { sql: string; params: unknown[]; role?: string; commit?: boolean; db?: string };
              try {
                const name = body.db ?? "shared";
                if (!DATABASES.includes(name as DatabaseName)) return Response.json({ error: `unknown test database ${name}` }, { status: 400 });
                const pg = await testDatabase(name as DatabaseName);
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
                  open.set(id, { release, pg });
                  await pg.exec("BEGIN");
                  // On Neon the Worker LOGS IN as stockroom_app. PGlite has one
                  // user, a superuser (who skips RLS), so we switch role instead.
                  // The role name comes from test code only, never from a request
                  // the Worker received, and is checked against a fixed list.
                  if (body.role === "stockroom_app" || body.role === "seed_tester") await pg.exec(`SET LOCAL ROLE ${body.role}`);
                  return Response.json({ id });
                }
                const [, kind, id = ""] = path.split("/");
                const tx = open.get(id);
                if (!tx) return Response.json({ error: `no open transaction ${id}` }, { status: 500 });
                // A transaction stays on the database it began on.
                if (kind === "tx") return await run(tx.pg, body.sql, body.params);
                if (kind === "end") {
                  open.delete(id);
                  try {
                    await tx.pg.exec(body.commit ? "COMMIT" : "ROLLBACK");
                  } finally {
                    tx.release();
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
