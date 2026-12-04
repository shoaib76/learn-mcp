/**
 * Runs one .sql file against your Neon branch and prints what each statement returns.
 * Used to look at the data while you learn, for example:
 *
 *   npm run db:sql -- scripts/anomalies.sql
 *
 * Add --remote to use the step-06 branch instead of the step-06-dev branch.
 */
import { readFileSync } from "node:fs";
import { targetName, withNeon } from "./neon.ts";

const file = process.argv.slice(2).find((arg) => arg.endsWith(".sql"));
if (!file) {
  console.error("Name a .sql file, for example: npm run db:sql -- scripts/anomalies.sql");
  process.exit(1);
}

type Result = { command: string; rowCount: number | null; rows: Record<string, unknown>[] };

console.log(`Running ${file} on the ${targetName}...\n`);
const output = await withNeon((db) => db.raw(readFileSync(file, "utf8")));
// One statement gives one result; several statements give a list of results.
const results = (Array.isArray(output) ? output : [output]) as Result[];
for (const result of results) {
  if (result.rows.length > 0) console.table(result.rows);
  else console.log(`${result.command}${result.rowCount != null ? ` (${result.rowCount} rows)` : ""}`);
}
