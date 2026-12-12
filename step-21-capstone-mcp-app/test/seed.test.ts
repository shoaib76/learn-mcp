import { afterAll, describe, expect, it } from "vitest";
import { setWorkerRole, testDatabase, testQuery } from "./setup";

// The seed function copy_demo_data must work for an owner that is HELD to row-level security.
// The test Postgres user is a superuser, so it would hide a mistake here. So this test makes a
// plain role with the rights of a seed script and no BYPASSRLS, and runs the seed as that role.

afterAll(() => setWorkerRole("stockroom_app"));

const TABLES = ["suppliers", "products", "purchase_orders", "purchase_order_lines", "stock_movements"];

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
    await testQuery("GRANT USAGE ON SCHEMA public TO seed_tester", []);
    await testQuery(`GRANT SELECT, INSERT ON ${TABLES.join(", ")} TO seed_tester`, []);
    await testQuery("GRANT EXECUTE ON FUNCTION copy_demo_data(text) TO seed_tester", []);

    const orgId = `seed-org-${crypto.randomUUID()}`;
    setWorkerRole("seed_tester");
    const result = await testDatabase.transaction(async (query) => {
      // Before the seed, with no company set, this role sees nothing at all.
      const [before] = await query("SELECT count(*)::int AS n FROM products", []);
      const [copied] = await query("SELECT copy_demo_data($1) AS products", [orgId]);
      const [again] = await query("SELECT copy_demo_data($1) AS products", [orgId]);
      return { before: before?.n, copied: copied?.products, again: again?.products };
    });
    setWorkerRole("stockroom_app");

    expect(result).toEqual({ before: 0, copied: 24, again: 0 });
    for (const table of TABLES) {
      const [mine] = await testQuery(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId]);
      const [demo] = await testQuery(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = 'demo'`, []);
      expect(mine?.n, table).toBe(demo?.n);
    }
    // Dates move forward: the newest sale is yesterday.
    const [newest] = await testQuery("SELECT (current_date - max(created_at)::date) AS days FROM stock_movements WHERE org_id = $1 AND kind = 'sold'", [orgId]);
    expect(Number(newest?.days)).toBeLessThanOrEqual(1);
  });

  it("refuses the demo company itself and an empty id", async () => {
    await expect(testQuery("SELECT copy_demo_data('demo')", [])).rejects.toThrow(/real company/);
    await expect(testQuery("SELECT copy_demo_data(' ')", [])).rejects.toThrow(/real company/);
  });
});
