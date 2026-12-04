/**
 * forTenant: the ONE place that tells the database which company a request
 * is for (book lessons 19.9 and 19.10). Every tool's queries go through it.
 *
 *   BEGIN;
 *   SELECT set_config('app.tenant_id', $1, true);   -- $1 = the caller's company
 *   ... the tool's queries ...
 *   COMMIT;
 *
 * Three details matter:
 *
 * - The company comes ONLY from the verified identity (the token's org_id,
 *   checked against D1 in identity.ts), never from a tool argument, a header
 *   or anything the model wrote.
 * - It is sent as a parameter ($1), never pasted into the SQL text.
 * - The last argument of set_config is `true`: "for this transaction only".
 *   When the transaction ends, Postgres forgets the company. Hyperdrive lends
 *   the same pooled connection to the next request, which may be another
 *   company's: with `false`, that request would start with OUR company still
 *   set. With `true`, it starts with none, and row-level security shows it
 *   nothing until it sets its own (it "fails closed").
 */
import type { Database, Query, TransactionOptions } from "./db";

/** The part of the identity forTenant needs. */
export type Tenant = { orgId: string };

export async function forTenant<T>(
  db: Database,
  tenant: Tenant,
  work: (query: Query) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  // Never reached through /mcp (index.ts refuses a token without a company),
  // but a blank company must never reach the database.
  if (!tenant.orgId || tenant.orgId.trim() === "") throw new Error("forTenant needs a company id");
  return db.transaction(async (query) => {
    await query("SELECT set_config('app.tenant_id', $1, true)", [tenant.orgId]);
    return work(query);
  }, options);
}
