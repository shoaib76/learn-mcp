/**
 * Applies the migrations in db/migrations/ to your Neon branch.
 *
 *   npm run db:migrate          your step-06-dev branch (DATABASE_URL in .dev.vars)
 *   npm run db:migrate:remote   your step-06 branch (DEPLOY_DATABASE_URL), before you deploy
 *
 * Safe to run again: files that already ran are skipped.
 */
import { applyMigrations } from "./migrations.ts";
import { targetName, withNeon } from "./neon.ts";

console.log(`Migrating the ${targetName}...`);
const applied = await withNeon((db) => applyMigrations(db, undefined, (line) => console.log(`  ${line}`)));
console.log(applied.length === 0 ? "Nothing to do: every migration has already run." : `Done: applied ${applied.length} migration(s).`);
