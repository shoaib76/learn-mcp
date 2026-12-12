/**
 * The tenant router: the ONE place that turns a tenant context into a
 * database connection (book lesson 19.7).
 *
 *   shared tier     -> HYPERDRIVE             (the shared database, rows kept apart by RLS)
 *   dedicated tier  -> HYPERDRIVE_ENTERPRISE  (that company's own database)
 *
 * Either way, the company is ALSO set for the transaction (forTenant), so
 * row-level security guards the dedicated database too. The tools only ever
 * call `databaseFor(tenant).run(...)`: none of them knows which tier it uses.
 */
import { env } from "cloudflare:workers";
import { openDatabase, type Query, type TransactionOptions } from "./db";
import { forTenant, type TenantContext } from "./tenant";
import { isDedicatedBinding, SHARED_BINDING, type DedicatedBinding } from "./tenant-databases";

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
