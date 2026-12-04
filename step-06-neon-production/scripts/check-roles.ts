/**
 * Runs the role check (scripts/role-check.ts) against your Neon branch: it
 * lists every way the Worker's role could get around row-level security.
 *
 *   npm run db:check           step-06-dev branch
 *   npm run db:check:remote    step-06 branch
 *
 * Run it after every migration. It ends with exit code 1 if anything is wrong.
 */
import { roleCheck } from "./role-check.ts";
import { targetName, withNeon } from "./neon.ts";

console.log(`Checking roles and row-level security on the ${targetName}...`);
const problems = await withNeon((db) => roleCheck((sql, params) => db.query(sql, params)));
if (problems.length === 0) {
  console.log("All good: stockroom_app cannot skip row-level security, and every company table is forced.");
} else {
  for (const problem of problems) console.log(`  PROBLEM: ${problem}`);
  process.exit(1);
}
