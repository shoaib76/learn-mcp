-- 0003: SECOND NORMAL FORM (2NF).
--
-- The rule: in a table whose key has several columns, every other column must
-- depend on the WHOLE key, not on just part of it.
--
-- What breaks it in staging.sales_1nf: the key is (org_id, order_no, line_no),
-- but order_date, customer_name, customer_email and customer_city depend only on
-- (org_id, order_no). They are facts about the ORDER, not about one line of it,
-- so an order with 3 lines stores its date and customer 3 times.
--
-- The fix: split it in two.
--   staging.orders_2nf       one row per order: date and customer
--   staging.order_lines_2nf  one row per line: product, prices and quantity

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_no       text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_no)
);

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_no     text          NOT NULL,
  line_no      integer       NOT NULL,
  product_name text          NOT NULL,
  category     text          NOT NULL,
  list_price   numeric(10,2) NOT NULL,
  unit_price   numeric(10,2) NOT NULL,
  quantity     integer       NOT NULL,
  PRIMARY KEY (org_id, order_no, line_no),
  -- Every line must belong to an order that exists, in the same company.
  FOREIGN KEY (org_id, order_no) REFERENCES staging.orders_2nf (org_id, order_no)
);

-- All lines of one order share the same date and customer, so any one line will do.
INSERT INTO staging.orders_2nf
SELECT DISTINCT ON (org_id, order_no)
       org_id, order_no, order_date, customer_name, customer_email, customer_city
  FROM staging.sales_1nf
 ORDER BY org_id, order_no, line_no;

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_no, line_no, product_name, category, list_price, unit_price, quantity
  FROM staging.sales_1nf;
