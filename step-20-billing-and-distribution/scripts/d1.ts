/**
 * Runs one SQL statement on this stage's sign-in database (D1) through the Cloudflare CLI and
 * returns its rows. The local copy (the one `npm run dev` uses) by default, or the real one on
 * Cloudflare with --staging or --production (stages.ts has each database's ID).
 */
import { cfOutput } from "./cf.ts";
import { isRemote, settings } from "./neon.ts";

export const D1_NAME = settings.d1.name;
export const D1_ID = settings.d1.id;

type RawResult = { results?: { columns: string[]; rows: unknown[][] } };

export function d1Query<T>(sql: string): T[] {
  if (D1_ID.startsWith("REPLACE-")) {
    console.error(`stages.ts has no D1 ID for this stage yet (${D1_NAME}). Create the database first.`);
    process.exit(1);
  }
  // `cf d1 raw` answers with columns and rows (it is also the one that works on the local copy).
  const output = cfOutput(["d1", "raw", D1_ID, "--sql", sql, ...(isRemote ? [] : ["--local"])]);
  const first = (JSON.parse(output) as RawResult[])[0]?.results;
  if (!first) return [];
  return first.rows.map((row) => Object.fromEntries(first.columns.map((column, i) => [column, row[i]])) as T);
}

/** Emails go into SQL text for D1 here, so allow only plain email characters. */
export function checkedEmail(value: string | undefined): string {
  if (!value || !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(value)) {
    console.error("Give the email you signed up with, for example: john@example.com");
    process.exit(1);
  }
  return value.toLowerCase();
}
