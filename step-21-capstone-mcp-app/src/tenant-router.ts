/**
 * The tenant router: the ONE place that turns a tenant context into a
 * database connection (book lesson 19.7).
 *
 *   shared tier     -> HYPERDRIVE             (the shared database, rows kept apart by RLS)
 *   dedicated tier  -> none in Stockroom Inventory (the enterprise tier was not chosen; see tenant-databases.ts)
 *
 * Either way, the company is ALSO set for the transaction (forTenant), so
 * row-level security guards the dedicated database too. The tools only ever
 * call `databaseFor(tenant).run(...)`: none of them knows which tier it uses.
 */
import { env } from "cloudflare:workers";
import { openDatabase, type Query, type TransactionOptions } from "./db";
import { forTenant, withoutTenant, type TenantContext } from "./tenant";
import { DEDICATED_DATABASES, isDedicatedBinding, SHARED_BINDING, type DedicatedBinding } from "./tenant-databases";

export type TenantData = {
  /** Runs `work` in one transaction on the company's database, with the company set. */
  run<T>(work: (query: Query) => Promise<T>, options?: TransactionOptions): Promise<T>;
};

export function databaseFor(tenant: TenantContext): TenantData {
  const binding = bindingFor(tenant);
  // env[binding] is one of our Hyperdrive bindings: the name was checked against a fixed list.
  const hyperdrive = env[binding];
  const db = openDatabase(hyperdrive.connectionString);
  return {
    run(work, options) {
      // One log line per transaction: which company went to which database.
      // It holds no data, only ids, so it is safe to keep (book lesson 19.10).
      console.log(
        JSON.stringify({ event: "tenant_database", requestId: tenant.requestId, orgId: tenant.orgId, tier: tenant.tier, database: binding }),
      );
      return forTenant(db, tenant, work, options);
    },
  };
}

/** The binding for a tenant, refusing anything not on the list in tenant-databases.ts. */
export function bindingFor(tenant: Pick<TenantContext, "tier" | "database">): typeof SHARED_BINDING | DedicatedBinding {
  if (tenant.tier === "shared") return SHARED_BINDING;
  if (tenant.tier === "dedicated" && isDedicatedBinding(tenant.database)) return tenant.database;
  // Never fall back to the shared database for a company that should not be there.
  throw new Error("Unknown tenant database");
}

/**
 * Step 20: which company a Stripe id was recorded against, searching every tenant database (a
 * dedicated company's checkout is in its own database). The Stripe webhook has no signed-in user,
 * so it cannot set a company first: it may only call the narrow lookup function, which returns one
 * company id or nothing. The webhook then sets THAT company with databaseFor() before changing anything.
 */
export async function companyForStripe(kind: "checkout" | "subscription", stripeId: string): Promise<string | undefined> {
  const lookup = kind === "checkout" ? "billing_company_for_checkout" : "billing_company_for_subscription";
  const bindings: (typeof SHARED_BINDING | DedicatedBinding)[] = [SHARED_BINDING, ...(Object.keys(DEDICATED_DATABASES) as DedicatedBinding[])];
  for (const binding of bindings) {
    const db = openDatabase(env[binding].connectionString);
    const [row] = await withoutTenant(db, (query) => query(`SELECT ${lookup}($1) AS org_id`, [stripeId]));
    if (typeof row?.org_id === "string") return row.org_id;
  }
  return undefined;
}
