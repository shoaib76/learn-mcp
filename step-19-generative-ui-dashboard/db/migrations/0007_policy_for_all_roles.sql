-- 0007: the tenant policy now applies to ALL roles, not only stockroom_app.
--
-- Migration 0006 wrote the policy `TO stockroom_app`. That left a trap:
-- FORCE ROW LEVEL SECURITY holds the table's OWNER to the policies too, and
-- with a policy only for the connector, an owner without BYPASSRLS would have
-- NO policy at all, so its seed and migration scripts would see nothing and
-- could write nothing. (On Neon today the owner, neondb_owner, has BYPASSRLS,
-- so nothing broke. On another host, or if Neon changes, it would.)
--
-- A policy with no TO clause is for every role. Now every role, the owner
-- included, sees and writes only the company set for the transaction, unless
-- the role has BYPASSRLS. And the owner's seed function sets the company the
-- same way the Worker does, so it works on any host.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.categories', 'public.customers', 'public.products', 'public.orders', 'public.order_items',
    'staging.flat_sales', 'staging.sales_1nf', 'staging.orders_2nf', 'staging.order_lines_2nf'
  ] LOOP
    EXECUTE format('DROP POLICY tenant_isolation ON %s', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL
         USING      (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))
         WITH CHECK (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))',
      t);
  END LOOP;
END
$$;

-- copy_demo_data, again, now setting the company before each read and write:
--   1. as the 'demo' company, read its rows into temporary tables
--      (a temporary table is private to this connection and has no policies);
--   2. as the target company, write them back with the new org_id.
-- set_config(..., true) lasts until the end of the caller's transaction.
-- CREATE OR REPLACE keeps the rights from 0006: only the owner may run it.
CREATE OR REPLACE FUNCTION copy_demo_data(target_org text) RETURNS integer
LANGUAGE plpgsql AS $$
BEGIN
  IF target_org IS NULL OR length(trim(target_org)) = 0 OR target_org = 'demo' THEN
    RAISE EXCEPTION 'copy_demo_data needs a real company id, not %', coalesce(target_org, 'NULL');
  END IF;

  -- Running it twice does nothing the second time.
  PERFORM set_config('app.tenant_id', target_org, true);
  IF EXISTS (SELECT 1 FROM orders WHERE org_id = target_org) THEN
    RETURN 0;
  END IF;

  -- 1. Read as the demo company.
  PERFORM set_config('app.tenant_id', 'demo', true);
  DROP TABLE IF EXISTS demo_flat, demo_categories, demo_customers, demo_products, demo_orders, demo_items;
  CREATE TEMP TABLE demo_flat       ON COMMIT DROP AS SELECT * FROM staging.flat_sales WHERE org_id = 'demo';
  CREATE TEMP TABLE demo_categories ON COMMIT DROP AS SELECT * FROM categories  WHERE org_id = 'demo';
  CREATE TEMP TABLE demo_customers  ON COMMIT DROP AS SELECT * FROM customers   WHERE org_id = 'demo';
  CREATE TEMP TABLE demo_products   ON COMMIT DROP AS SELECT * FROM products    WHERE org_id = 'demo';
  CREATE TEMP TABLE demo_orders     ON COMMIT DROP AS SELECT * FROM orders      WHERE org_id = 'demo';
  CREATE TEMP TABLE demo_items      ON COMMIT DROP AS SELECT * FROM order_items WHERE org_id = 'demo';

  -- 2. Write as the target company.
  PERFORM set_config('app.tenant_id', target_org, true);

  INSERT INTO staging.flat_sales
  SELECT target_org, row_no, order_no, order_date, customer_name, customer_email, customer_city,
         product_name, category, list_price, unit_price, quantity
    FROM demo_flat
      ON CONFLICT DO NOTHING;

  INSERT INTO categories (org_id, category_id, name)
  SELECT target_org, category_id, name FROM demo_categories;

  INSERT INTO customers (org_id, customer_id, name, email, city)
  SELECT target_org, customer_id, name, email, city FROM demo_customers;

  INSERT INTO products (org_id, product_id, category_id, name, list_price)
  SELECT target_org, product_id, category_id, name, list_price FROM demo_products;

  INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date)
  SELECT target_org, order_id, order_no, customer_id, order_date FROM demo_orders;

  INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
  SELECT target_org, order_id, line_no, product_id, quantity, unit_price FROM demo_items;

  DROP TABLE demo_flat, demo_categories, demo_customers, demo_products, demo_orders, demo_items;

  RETURN (SELECT count(*) FROM orders WHERE org_id = target_org);
END;
$$;
