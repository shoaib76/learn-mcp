-- 0006: the connector role and row-level security (book lessons 19.8 to 19.10).
--
-- Two roles from now on:
--   the OWNER role (neondb_owner on Neon) runs these migrations and the
--     scripts. It made the tables, so it owns them. It never serves a request.
--   the CONNECTOR role, stockroom_app, is the ONLY role the Worker uses. It
--     can read and write business rows, but it cannot change the schema, and
--     it cannot skip row-level security (NOBYPASSRLS).
--
-- Row-level security (RLS) makes Postgres itself hide every row whose org_id
-- is not the company set for the current transaction. It is a second guard
-- behind the `WHERE org_id = $1` in every query: if one query forgets its
-- filter, the database still shows that query only the caller's rows.
--
-- The role is made here, in SQL, not in the Neon dashboard: roles made in a
-- hosting dashboard may get BYPASSRLS (book lesson 19.8). It starts with
-- NOLOGIN and no password. `npm run db:app-role` gives it a random password,
-- per branch, and saves it in .dev.vars, so no password is ever in git.

-- ---- 1. The connector role ----
-- Roles belong to the whole database server, not to one database, so this
-- checks first (running this file on a server that has the role already is fine).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
$$;
-- If the role already existed, refuse to go on when it could skip RLS.
-- (We cannot just ALTER it: on Neon the owner is not a superuser, and only a
-- superuser may change the SUPERUSER setting, even to switch it off.)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app' AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'The role stockroom_app exists already and can skip row-level security. Drop it, then run the migrations again.';
  END IF;
END
$$;

-- ---- 2. What the connector may do (least privilege) ----
-- It may use the two schemas, but not create anything in them.
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;
REVOKE CREATE ON SCHEMA public, staging FROM PUBLIC, stockroom_app;

-- The five business tables: read and write rows. No TRUNCATE, no ALTER, no DROP.
GRANT SELECT, INSERT, UPDATE, DELETE
   ON categories, customers, products, orders, order_items
   TO stockroom_app;

-- The staging tables (the old spreadsheet, for compare_designs): read only.
GRANT SELECT
   ON staging.flat_sales, staging.sales_1nf, staging.orders_2nf, staging.order_lines_2nf
   TO stockroom_app;

-- Nothing at all on schema_migrations: the Worker has no business there.

-- TRUNCATE empties a whole table and row-level security does NOT apply to it
-- (lesson 19.10). The connector never got it; take it from the owner too.
-- (The owner could give it back to itself, so `npm run db:check` looks for it.)
REVOKE TRUNCATE
    ON categories, customers, products, orders, order_items,
       staging.flat_sales, staging.sales_1nf, staging.orders_2nf, staging.order_lines_2nf
  FROM PUBLIC, CURRENT_USER;

-- Postgres lets EVERY role run a new function unless told otherwise.
-- copy_demo_data (0005) reads the demo company's rows, so only the owner may run it.
REVOKE EXECUTE ON FUNCTION copy_demo_data(text) FROM PUBLIC;
-- And the same for any function the owner makes later.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- ---- 3. Row-level security on every table that holds company rows ----
-- ENABLE turns RLS on. FORCE makes it apply to the table's owner too, so no
-- role can skip it by accident. (A role with BYPASSRLS, like neondb_owner on
-- Neon, still skips it: that is why the Worker never connects as the owner.)
--
-- The policy, for the connector role, for every command (FOR ALL):
--   USING      which rows a query may SEE, UPDATE or DELETE
--   WITH CHECK which rows a query may WRITE (a new or changed row)
-- Both say: only rows of the company set for this transaction.
--
-- current_setting('app.tenant_id', true) gives NULL when no company is set
-- (the `true` means "no error if missing"), and NULLIF turns an empty
-- setting into NULL too. `org_id = NULL` is never true, so a query with no
-- company sees NO rows and can write none. That is "failing closed".
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.categories', 'public.customers', 'public.products', 'public.orders', 'public.order_items',
    'staging.flat_sales', 'staging.sales_1nf', 'staging.orders_2nf', 'staging.order_lines_2nf'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL TO stockroom_app
         USING      (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))
         WITH CHECK (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))',
      t);
  END LOOP;
END
$$;
