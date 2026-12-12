/**
 * Runs the role check (scripts/role-check.ts) against EVERY tenant database on
 * your Neon branch (the shared one and each dedicated one): it lists every way
 * the Worker's role could get around row-level security.
 *
 *   npm run db:check               step-20-dev branch
 *   npm run db:check:staging       step-20-staging branch
 *   npm run db:check:production    step-20 branch
 *
 * Run it after every migration. It ends with exit code 1 if anything is wrong.
 */
import { roleCheck } from "./role-check.ts";
import { targetName, tenantDatabases, withConnection } from "./neon.ts";

console.log(`Checking roles and row-level security on the ${targetName}...`);
let failed = false;
for (const { label, url } of tenantDatabases()) {
  const problems = await withConnection(url, (db) => roleCheck((sql, params) => db.query(sql, params)));
  if (problems.length === 0) {
    console.log(`  ${label}: all good. stockroom_app cannot skip row-level security, and every company table is forced.`);
  } else {
    failed = true;
    for (const problem of problems) console.log(`  ${label}: PROBLEM: ${problem}`);
  }
}
if (failed) process.exit(1);
