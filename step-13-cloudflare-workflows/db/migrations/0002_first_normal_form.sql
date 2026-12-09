-- 0002: FIRST NORMAL FORM (1NF).
--
-- The rule: every cell holds ONE value, and there are no repeating groups.
--
-- What breaks it in staging.flat_sales: a few rows hold several products in one
-- cell, for example product_name = 'Black Tea 950g, Green Tea 100 bags' and
-- quantity = '3, 2'. You cannot add up quantity, or find every order of Black
-- Tea, without first cutting those cells apart.
--
-- The fix: one row per product per order (an "order line"), with real number
-- types. The key is (org_id, order_no, line_no): which company, which order,
-- which line of that order.

CREATE TABLE staging.sales_1nf (
  org_id         text          NOT NULL,
  order_no       text          NOT NULL,
  line_no        integer       NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product_name   text          NOT NULL,
  category       text          NOT NULL,
  list_price     numeric(10,2) NOT NULL,
  unit_price     numeric(10,2) NOT NULL,
  quantity       integer       NOT NULL,
  PRIMARY KEY (org_id, order_no, line_no)
);

-- string_to_array cuts "A, B" into {A, B}. unnest with several arrays walks
-- them side by side, so the 1st product goes with the 1st quantity, and so on.
INSERT INTO staging.sales_1nf
SELECT f.org_id,
       f.order_no,
       row_number() OVER (PARTITION BY f.org_id, f.order_no ORDER BY f.row_no, item.n)::integer AS line_no,
       f.order_date,
       f.customer_name,
       f.customer_email,
       f.customer_city,
       trim(item.product_name),
       trim(item.category),
       trim(item.list_price)::numeric(10,2),
       trim(item.unit_price)::numeric(10,2),
       trim(item.quantity)::integer
  FROM staging.flat_sales f
 CROSS JOIN LATERAL unnest(
         string_to_array(f.product_name, ','),
         string_to_array(f.category, ','),
         string_to_array(f.list_price, ','),
         string_to_array(f.unit_price, ','),
         string_to_array(f.quantity, ',')
       ) WITH ORDINALITY AS item(product_name, category, list_price, unit_price, quantity, n);
