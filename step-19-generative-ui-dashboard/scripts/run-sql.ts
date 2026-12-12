/**
 * Runs one .sql file against your Neon branch and prints what each statement returns.
 * Used to look at the data while you learn, for example:
 *
 *   npm run db:sql -- scripts/anomalies.sql
 *
 * Add --staging (step-19-staging branch) or --production (step-19 branch); with no flag, step-19-dev.
 * Add --enterprise to run it on the dedicated database (stockroom_enterprise)
 * instead of the shared one, for example to see where each company's orders went:
 *
 *   npm run db:sql -- scripts/where-is-the-data.sql --production
 *   npm run db:sql -- scripts/where-is-the-data.sql --staging --enterprise
 */
import { readFileSync } from "node:fs";
import { DEDICATED_DATABASES } from "../src/tenant-databases.ts";
import { onDatabase, ownerUrl, targetName, withConnection } from "./neon.ts";

const file = process.argv.slice(2).find((arg) => arg.endsWith(".sql"));
if (!file) {
  console.error("Name a .sql file, for example: npm run db:sql -- scripts/anomalies.sql");
  process.exit(1);
}

type Result = { command: string; rowCount: number | null; rows: Record<string, unknown>[] };

const database = process.argv.includes("--enterprise") ? DEDICATED_DATABASES.HYPERDRIVE_ENTERPRISE : undefined;
const url = database ? onDatabase(ownerUrl(), database) : ownerUrl();
console.log(`Running ${file} on the ${targetName}, ${database ? `dedicated database ${database}` : "shared database"}...\n`);
const output = await withConnection(url, (db) => db.raw(readFileSync(file, "utf8")));
// One statement gives one result; several statements give a list of results.
const results = (Array.isArray(output) ? output : [output]) as Result[];
for (const result of results) {
  if (result.rows.length > 0) console.table(result.rows);
  else console.log(`${result.command}${result.rowCount != null ? ` (${result.rowCount} rows)` : ""}`);
}
