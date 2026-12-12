/**
 * Applies the migrations in db/migrations/ to EVERY tenant database on your
 * Neon branch: the shared one (neondb) and each dedicated company's database
 * (src/tenant-databases.ts). A dedicated database that does not exist yet is
 * created first.
 *
 *   npm run db:migrate              your step-20-dev branch (DATABASE_URL in .dev.vars)
 *   npm run db:migrate:staging      your step-20-staging branch (STAGING_DATABASE_URL), before a staging deploy
 *   npm run db:migrate:production   your step-20 branch (DEPLOY_DATABASE_URL), before a production deploy
 * Always staging first: a migration that fails there never reaches production. Write migrations that the
 * version already running can live with (add a column first, use it later, drop old parts last).
 *
 * Every database gets the SAME numbered files, so the tools work the same on
 * all of them. Safe to run again: files that already ran are skipped.
 */
import { applyMigrations } from "./migrations.ts";
import { createDatabaseIfMissing, targetName, tenantDatabases, withConnection } from "./neon.ts";

console.log(`Migrating every tenant database on the ${targetName}...`);
let total = 0;
for (const { label, database, url } of tenantDatabases()) {
  if (!label.startsWith("shared") && (await createDatabaseIfMissing(database))) {
    console.log(`\nCreated the database ${database}.`);
  }
  console.log(`\n${label}:`);
  const applied = await withConnection(url, (db) => applyMigrations(db, undefined, (line) => console.log(`  ${line}`)));
  total += applied.length;
}
console.log(total === 0 ? "\nNothing to do: every migration has already run everywhere." : `\nDone: applied ${total} migration(s) in all.`);
