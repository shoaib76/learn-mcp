/**
 * Runs one .sql file against your Neon branch, as the owner, and prints what each statement returns.
 * Used to look at the data while you learn, for example:
 *
 *   npm run db:sql -- scripts/stock-check.sql
 *
 * Add --staging (staging branch) or --production (production branch); with no flag, the dev branch.
 */
import { readFileSync } from "node:fs";
import { ownerUrl, targetName, withConnection } from "./neon.ts";

const file = process.argv.slice(2).find((arg) => arg.endsWith(".sql"));
if (!file) {
  console.error("Name a .sql file, for example: npm run db:sql -- scripts/stock-check.sql");
  process.exit(1);
}

type Result = { command: string; rowCount: number | null; rows: Record<string, unknown>[] };

console.log(`Running ${file} on the ${targetName}...\n`);
const output = await withConnection(ownerUrl(), (db) => db.raw(readFileSync(file, "utf8")));
// One statement gives one result; several statements give a list of results.
const results = (Array.isArray(output) ? output : [output]) as Result[];
for (const result of results) {
  if (result.rows.length > 0) console.table(result.rows);
  else console.log(`${result.command}${result.rowCount != null ? ` (${result.rowCount} rows)` : ""}`);
}
