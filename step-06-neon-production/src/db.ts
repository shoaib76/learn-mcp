/**
 * The Worker's connection to Neon Postgres, through Cloudflare Hyperdrive.
 *
 * Step 5 sent each query to Neon as its own HTTPS request. That cannot hold a
 * transaction open, and row-level security needs one: the company is set for
 * one transaction only (see tenant.ts). So step 6 uses the standard Postgres
 * driver, `pg`, which talks to Postgres over a real connection.
 *
 * Opening a new connection to Neon for every tool call would be slow (a TLS
 * and login handshake each time, from wherever the Worker runs) and could use
 * up Neon's connection limit. Hyperdrive keeps a pool of warm connections near
 * the database and lends one to us. Making a new `Client` per transaction is
 * cheap, because the expensive part (the real connection) stays in the pool.
 *
 * The connection string comes from env.HYPERDRIVE.connectionString. It logs
 * in as the stockroom_app role, which cannot skip row-level security.
 */
import { Client } from "pg";

/** One row of a result: column name -> value. */
export type Row = Record<string, unknown>;

/**
 * Runs one SQL statement with $1, $2... parameters and returns its rows.
 * Parameters are sent separately from the SQL text, so a value can never
 * change what the SQL does (no SQL injection).
 */
export type Query = (sql: string, params: unknown[]) => Promise<Row[]>;

export type TransactionOptions = {
  /** true for tools that only read: Postgres then refuses any write in this transaction. */
  readOnly?: boolean;
};

/** The only way the tools reach the database: one transaction at a time. */
export type Database = {
  /**
   * Opens a connection, starts a transaction, runs `work`, and commits.
   * If `work` throws, everything it wrote is rolled back. The connection is
   * always handed back to Hyperdrive's pool at the end.
   * Tools never call this directly: they call forTenant (tenant.ts), which also sets the company.
   */
  transaction<T>(work: (query: Query) => Promise<T>, options?: TransactionOptions): Promise<T>;
};

export function openDatabase(connectionString: string): Database {
  return {
    async transaction(work, options = {}) {
      const client = new Client({ connectionString });
      // A connection can drop while it sits idle. Without a listener, pg would raise
      // that as an unhandled error and crash the request. We log only the error code.
      client.on("error", (error: Error & { code?: string }) => {
        console.error(JSON.stringify({ event: "database_connection_error", code: error.code ?? "unknown" }));
      });
      await client.connect();
      const query: Query = async (sql, params) => (await client.query(sql, params)).rows as Row[];
      try {
        await client.query(options.readOnly ? "BEGIN READ ONLY" : "BEGIN");
        const result = await work(query);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        // Undo every write of this transaction. If even ROLLBACK fails (the
        // connection is gone), Postgres undoes it anyway, so we ignore that.
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        await client.end().catch(() => undefined);
      }
    },
  };
}
