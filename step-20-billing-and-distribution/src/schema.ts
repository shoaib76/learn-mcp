/**
 * What `describe_schema` reads: the tables, their columns and their keys,
 * straight from Postgres's own catalog, plus how many rows the caller's company
 * has in each business table.
 */
import type { Query } from "./db";

export type ColumnInfo = { name: string; type: string; nullable: boolean };
export type TableInfo = {
  schema: string;
  table: string;
  columns: ColumnInfo[];
  /** Keys and rules, written the way Postgres prints them, for example "PRIMARY KEY (org_id, order_id)". */
  constraints: string[];
  /** Rows owned by the caller's company (business tables only). */
  rowsForYourCompany?: number;
};

// The normalized tables the tools use, in the order a reader should meet them.
// company_settings is from step 7; the two policy tables are from step 8; company_playbooks is from step 10; the two import tables are from step 12; reports is from step 13; events is from step 15.
const BUSINESS_TABLES = ["categories", "customers", "products", "orders", "order_items", "company_settings", "policy_documents", "policy_passages", "company_playbooks", "imports", "import_rows", "reports", "events"];

/** Schema names are fixed by us (an enum in the tool), never typed freely. */
export async function describeSchema(query: Query, orgId: string, includeStaging: boolean): Promise<TableInfo[]> {
  // The SQL below always takes two schema names ($1, $2). Without staging, we pass "public" twice.
  const schemas = includeStaging ? ["public", "staging"] : ["public", "public"];

  const [columns, constraints, counts] = await Promise.all([
    query(
      `
SELECT c.table_schema AS schema, c.table_name AS table, c.column_name AS name,
       -- An extension's type, like pgvector's, is "USER-DEFINED" here; udt_name is its real name.
       CASE WHEN c.data_type = 'USER-DEFINED' THEN c.udt_name ELSE c.data_type END AS type, (c.is_nullable = 'YES') AS nullable
  FROM information_schema.columns c
  JOIN information_schema.tables t
    ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
 WHERE c.table_schema IN ($1, $2)
   -- Step 20: the billing tables are not sales data, so the sales schema leaves them out.
   AND c.table_name NOT IN ('schema_migrations', 'plans', 'company_billing', 'checkout_sessions', 'stripe_events')
 ORDER BY c.table_schema, c.table_name, c.ordinal_position`,
      schemas,
    ),
    // contype: p = primary key, f = foreign key, u = unique, c = check.
    query(
      `
SELECT n.nspname AS schema, t.relname AS table, pg_get_constraintdef(con.oid) AS definition
  FROM pg_constraint con
  JOIN pg_class t     ON t.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
 WHERE n.nspname IN ($1, $2)
   AND t.relname NOT IN ('schema_migrations', 'plans', 'company_billing', 'checkout_sessions', 'stripe_events')
   AND con.contype IN ('p', 'f', 'u', 'c')
 ORDER BY n.nspname, t.relname, position(con.contype::text IN 'pfuc'), con.conname`,
      schemas,
    ),
    query(
      `
SELECT 'categories' AS table, count(*)::int AS rows FROM categories WHERE org_id = $1
UNION ALL SELECT 'customers',   count(*)::int FROM customers   WHERE org_id = $1
UNION ALL SELECT 'products',    count(*)::int FROM products    WHERE org_id = $1
UNION ALL SELECT 'orders',      count(*)::int FROM orders      WHERE org_id = $1
UNION ALL SELECT 'order_items', count(*)::int FROM order_items WHERE org_id = $1
UNION ALL SELECT 'company_settings', count(*)::int FROM company_settings WHERE org_id = $1
UNION ALL SELECT 'policy_documents', count(*)::int FROM policy_documents WHERE org_id = $1
UNION ALL SELECT 'policy_passages', count(*)::int FROM policy_passages WHERE org_id = $1
UNION ALL SELECT 'company_playbooks', count(*)::int FROM company_playbooks WHERE org_id = $1
UNION ALL SELECT 'imports', count(*)::int FROM imports WHERE org_id = $1
UNION ALL SELECT 'import_rows', count(*)::int FROM import_rows WHERE org_id = $1
UNION ALL SELECT 'reports', count(*)::int FROM reports WHERE org_id = $1
UNION ALL SELECT 'events', count(*)::int FROM events WHERE org_id = $1`,
      [orgId],
    ),
  ]);

  const tables = new Map<string, TableInfo>();
  for (const c of columns) {
    const key = `${String(c.schema)}.${String(c.table)}`;
    const info = tables.get(key) ?? { schema: String(c.schema), table: String(c.table), columns: [], constraints: [] };
    info.columns.push({ name: String(c.name), type: String(c.type), nullable: c.nullable === true });
    tables.set(key, info);
  }
  for (const c of constraints) {
    tables.get(`${String(c.schema)}.${String(c.table)}`)?.constraints.push(String(c.definition));
  }
  for (const c of counts) {
    const info = tables.get(`public.${String(c.table)}`);
    if (info) info.rowsForYourCompany = Number(c.rows);
  }

  // Business tables first, in reading order, then anything else (the staging tables).
  const rank = (t: TableInfo) => (t.schema === "public" ? BUSINESS_TABLES.indexOf(t.table) : 100);
  return [...tables.values()].sort((a, b) => rank(a) - rank(b) || a.schema.localeCompare(b.schema) || a.table.localeCompare(b.table));
}
