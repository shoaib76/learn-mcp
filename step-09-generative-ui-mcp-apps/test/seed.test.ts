import { afterAll, describe, expect, it } from "vitest";
import { setWorkerRole, testDatabase, testQuery } from "./setup";

// The seed function copy_demo_data must work for an owner that is HELD to
// row-level security (migration 0007). On Neon the owner has BYPASSRLS, and
// the test Postgres user is a superuser, so both would hide a mistake here.
// So this test makes a plain role with the rights of a seed script and no
// BYPASSRLS, and runs the seed as that role.

afterAll(() => setWorkerRole("stockroom_app"));

describe("copy_demo_data, run by a role that cannot skip row-level security", () => {
  it("sets the company itself: it reads the demo rows and writes the new company's rows", async () => {
    await testQuery(
      `DO $$
       BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'seed_tester') THEN
           CREATE ROLE seed_tester NOLOGIN NOBYPASSRLS;
         END IF;
         EXECUTE format('GRANT TEMPORARY ON DATABASE %I TO seed_tester', current_database());
       END $$`,
      [],
    );
    await testQuery("GRANT USAGE ON SCHEMA public, staging TO seed_tester", []);
    await testQuery("GRANT SELECT, INSERT ON categories, customers, products, orders, order_items, staging.flat_sales TO seed_tester", []);
    await testQuery("GRANT EXECUTE ON FUNCTION copy_demo_data(text) TO seed_tester", []);

    const orgId = `seed-org-${crypto.randomUUID()}`;
    setWorkerRole("seed_tester");
    const result = await testDatabase.transaction(async (query) => {
      // Before the seed, with no company set, this role sees nothing at all.
      const [before] = await query("SELECT count(*)::int AS n FROM orders", []);
      const [copied] = await query("SELECT copy_demo_data($1) AS orders", [orgId]);
      const [again] = await query("SELECT copy_demo_data($1) AS orders", [orgId]);
      return { before: before?.n, copied: copied?.orders, again: again?.orders };
    });
    setWorkerRole("stockroom_app");

    expect(result).toEqual({ before: 0, copied: 244, again: 0 });
    const [saved] = await testQuery("SELECT count(*)::int AS n FROM order_items WHERE org_id = $1", [orgId]);
    expect(Number(saved?.n)).toBeGreaterThan(244);
  });
});
