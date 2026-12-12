/**
 * The role check (book lessons 19.8 and 19.10): reads the database's own
 * catalog and lists every way the connector role could get around
 * row-level security. An empty list means all is well.
 *
 * It runs in two places:
 *   npm run db:check (and db:check:staging, db:check:production)  against your Neon branches
 *   test/data-matrix.test.ts                against the test Postgres
 * so it imports nothing from Node.js: it only needs a way to run a query.
 */

type RunQuery = (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>;

export const CONNECTOR_ROLE = "stockroom_app";

/** Every table that holds company rows. Each must have RLS forced and the tenant policy. */
export const TENANT_TABLES = [
  "public.categories",
  "public.customers",
  "public.products",
  "public.orders",
  "public.order_items",
  "public.company_settings",
  "public.company_playbooks",
  "public.imports",
  "public.import_rows",
  "public.reports",
  "public.events", // step 15
  "public.policy_documents",
  "public.policy_passages",
  "public.company_billing", // step 20
  "public.checkout_sessions",
  "public.stripe_events",
  "staging.flat_sales",
  "staging.sales_1nf",
  "staging.orders_2nf",
  "staging.order_lines_2nf",
];

/**
 * Step 20: the ONLY functions the connector may run with the owner's rights: the Stripe webhook's
 * narrow lookups (migration 0016). Each takes one Stripe id and returns one company id, nothing
 * else. Any other SECURITY DEFINER function, or a change to these two, is still reported.
 */
export const ALLOWED_LOOKUPS: Record<string, string> = {
  "billing_company_for_checkout(text)": "SELECT org_id FROM checkout_sessions WHERE session_id = p_session_id",
  "billing_company_for_subscription(text)": "SELECT org_id FROM company_billing WHERE stripe_subscription_id = p_subscription_id",
};

// The schemas our own objects live in. Postgres's own catalog schemas are left out.
const OUR_SCHEMAS = ["public", "staging"];

export async function roleCheck(query: RunQuery): Promise<string[]> {
  const problems: string[] = [];

  // 1. The connector role exists and cannot skip RLS, directly or through another role.
  const [role] = await query(
    `SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb,
            (SELECT count(*) FROM pg_auth_members m WHERE m.member = r.oid)::int AS member_of
       FROM pg_roles r WHERE rolname = $1`,
    [CONNECTOR_ROLE],
  );
  if (!role) return [`The role ${CONNECTOR_ROLE} does not exist. Run the migrations.`];
  if (role.rolsuper) problems.push(`${CONNECTOR_ROLE} is a superuser (superusers skip RLS).`);
  if (role.rolbypassrls) problems.push(`${CONNECTOR_ROLE} has BYPASSRLS.`);
  if (role.rolcreaterole || role.rolcreatedb) problems.push(`${CONNECTOR_ROLE} can create roles or databases.`);
  if (Number(role.member_of) > 0) problems.push(`${CONNECTOR_ROLE} is a member of another role and could get its rights.`);

  // 2. Every company table: RLS on and forced, a policy that covers the connector with
  // BOTH USING and WITH CHECK on app.tenant_id, org_id in the primary key, and
  // no TRUNCATE right for the connector or the owner.
  const tables = await query(
    `SELECT n.nspname || '.' || c.relname AS name,
            c.relrowsecurity AS enabled,
            c.relforcerowsecurity AS forced,
            (SELECT count(*) FROM pg_policy p
              WHERE p.polrelid = c.oid
                AND p.polcmd = '*'
                -- for all roles (0 means PUBLIC) or for the connector by name
                AND (0 = ANY (p.polroles) OR (SELECT oid FROM pg_roles WHERE rolname = $1) = ANY (p.polroles))
                AND pg_get_expr(p.polqual, p.polrelid) LIKE '%current_setting(''app.tenant_id''::text, true)%'
                AND pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%current_setting(''app.tenant_id''::text, true)%'
            )::int AS good_policies,
            EXISTS (SELECT 1 FROM pg_constraint k
                     JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
                    WHERE k.conrelid = c.oid AND k.contype = 'p' AND a.attname = 'org_id') AS org_in_key,
            -- The table's rights list. NULL means "the defaults", where the owner has every right.
            EXISTS (SELECT 1 FROM aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl
                    WHERE acl.privilege_type = 'TRUNCATE'
                      AND acl.grantee IN (c.relowner, (SELECT oid FROM pg_roles WHERE rolname = $1), 0)) AS truncate_allowed
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'r' AND n.nspname || '.' || c.relname = ANY ($2::text[])`,
    [CONNECTOR_ROLE, TENANT_TABLES],
  );
  for (const name of TENANT_TABLES) {
    const t = tables.find((row) => row.name === name);
    if (!t) {
      problems.push(`${name} is missing.`);
      continue;
    }
    if (!t.enabled) problems.push(`${name}: row-level security is not enabled.`);
    if (!t.forced) problems.push(`${name}: row-level security is not forced.`);
    if (Number(t.good_policies) === 0) {
      problems.push(`${name}: no FOR ALL policy covering ${CONNECTOR_ROLE} with both USING and WITH CHECK on app.tenant_id.`);
    }
    if (!t.org_in_key) problems.push(`${name}: org_id is not part of the primary key.`);
    if (t.truncate_allowed) problems.push(`${name}: the owner or ${CONNECTOR_ROLE} may TRUNCATE it (RLS does not stop TRUNCATE).`);
  }

  // 3. Any other table in our schemas with an org_id column must be on the list above.
  const unlisted = await query(
    `SELECT DISTINCT table_schema || '.' || table_name AS name
       FROM information_schema.columns
      WHERE column_name = 'org_id' AND table_schema = ANY ($1::text[])
        AND table_schema || '.' || table_name <> ALL ($2::text[])
        AND table_name IN (SELECT relname FROM pg_class WHERE relkind = 'r')`,
    [OUR_SCHEMAS, TENANT_TABLES],
  );
  for (const t of unlisted) problems.push(`${String(t.name)} has an org_id column but is not on the RLS list.`);

  // 4. No SECURITY DEFINER function the connector can run: such a function runs
  // with its owner's rights, and the owner skips RLS.
  const definers = await query(
    `SELECT p.oid::regprocedure::text AS name, btrim(p.prosrc) AS body
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND has_function_privilege($1, p.oid, 'EXECUTE')`,
    [CONNECTOR_ROLE],
  );
  // An allowed lookup passes only if its body is still exactly the narrow one.
  const allowed = (f: Record<string, unknown>) => ALLOWED_LOOKUPS[String(f.name)] === String(f.body).replace(/\s+/g, " ").trim();
  for (const f of definers) if (!allowed(f)) problems.push(`${CONNECTOR_ROLE} can run the SECURITY DEFINER function ${String(f.name)}.`);

  // ...and none of OUR functions at all: they are owner tools, like copy_demo_data.
  // (pgvector's functions live in public too. They belong to an extension, deptype 'e',
  // not to us, and a search needs them, so they are left out.)
  const ours = await query(
    `SELECT p.oid::regprocedure::text AS name
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = ANY ($2::text[]) AND p.prokind = 'f'
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
        AND has_function_privilege($1, p.oid, 'EXECUTE')`,
    [CONNECTOR_ROLE, OUR_SCHEMAS],
  );
  for (const f of ours) if (!(String(f.name) in ALLOWED_LOOKUPS)) problems.push(`${CONNECTOR_ROLE} can run the owner's function ${String(f.name)}.`);

  // 5. No view the connector can read unless it is security_invoker (a normal
  // view reads its tables with its OWNER's rights), and no materialized view
  // (it is a saved copy of rows, with no RLS of its own).
  const views = await query(
    `SELECT n.nspname || '.' || c.relname AS name, c.relkind::text AS kind,
            coalesce('security_invoker=true' = ANY (c.reloptions) OR 'security_invoker=on' = ANY (c.reloptions), false) AS invoker
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('v', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND has_table_privilege($1, c.oid, 'SELECT')`,
    [CONNECTOR_ROLE],
  );
  for (const v of views) {
    if (v.kind === "m") problems.push(`${CONNECTOR_ROLE} can read the materialized view ${String(v.name)}.`);
    else if (!v.invoker) problems.push(`${CONNECTOR_ROLE} can read the view ${String(v.name)}, which is not security_invoker.`);
  }

  // 6. The connector cannot change the schema.
  const [schemaRights] = await query(
    `SELECT has_schema_privilege($1, 'public', 'CREATE') OR has_schema_privilege($1, 'staging', 'CREATE') AS can_create`,
    [CONNECTOR_ROLE],
  );
  if (schemaRights?.can_create) problems.push(`${CONNECTOR_ROLE} can create objects in public or staging.`);

  return problems;
}
