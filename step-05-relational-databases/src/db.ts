/**
 * The Worker's connection to Neon Postgres.
 *
 * We use Neon's own driver, @neondatabase/serverless, in its HTTP mode: each
 * query is one HTTPS request to Neon. That suits a Worker well: there is no
 * connection to open, keep or close, and nothing is kept in memory between
 * requests. (Step 6 moves to Hyperdrive for pooled, faster connections.)
 */
import { neon } from "@neondatabase/serverless";

/** One row of a result: column name -> value. */
export type Row = Record<string, unknown>;

/**
 * Runs one SQL statement with $1, $2... parameters and returns its rows.
 * Parameters are sent separately from the SQL text, so a value can never
 * change what the SQL does (no SQL injection).
 */
export type Query = (sql: string, params: unknown[]) => Promise<Row[]>;

export function connect(databaseUrl: string): Query {
  const sql = neon(databaseUrl);
  return (text, params) => sql.query(text, params) as Promise<Row[]>;
}
