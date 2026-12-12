-- 0005: a helper that copies the demo company's sales into a real company.
--
-- All the sample data above belongs to org_id 'demo'. When you sign in, your
-- company has its own random id, so it starts with no sales. `npm run db:seed`
-- calls this function with your company's id, and from then on your signed-in
-- account sees the same sample data as its own.
--
-- The ids are copied as they are. That is safe because org_id is part of every
-- key: (your company, order 7) and ('demo', order 7) are different rows.

CREATE FUNCTION copy_demo_data(target_org text) RETURNS integer
LANGUAGE plpgsql AS $$
BEGIN
  IF target_org IS NULL OR length(trim(target_org)) = 0 OR target_org = 'demo' THEN
    RAISE EXCEPTION 'copy_demo_data needs a real company id, not %', coalesce(target_org, 'NULL');
  END IF;

  -- Running it twice does nothing the second time.
  IF EXISTS (SELECT 1 FROM orders WHERE org_id = target_org) THEN
    RETURN 0;
  END IF;

  INSERT INTO staging.flat_sales
  SELECT target_org, row_no, order_no, order_date, customer_name, customer_email, customer_city,
         product_name, category, list_price, unit_price, quantity
    FROM staging.flat_sales WHERE org_id = 'demo'
      ON CONFLICT DO NOTHING;

  INSERT INTO categories (org_id, category_id, name)
  SELECT target_org, category_id, name FROM categories WHERE org_id = 'demo';

  INSERT INTO customers (org_id, customer_id, name, email, city)
  SELECT target_org, customer_id, name, email, city FROM customers WHERE org_id = 'demo';

  INSERT INTO products (org_id, product_id, category_id, name, list_price)
  SELECT target_org, product_id, category_id, name, list_price FROM products WHERE org_id = 'demo';

  INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date)
  SELECT target_org, order_id, order_no, customer_id, order_date FROM orders WHERE org_id = 'demo';

  INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
  SELECT target_org, order_id, line_no, product_id, quantity, unit_price FROM order_items WHERE org_id = 'demo';

  RETURN (SELECT count(*) FROM orders WHERE org_id = target_org);
END;
$$;
