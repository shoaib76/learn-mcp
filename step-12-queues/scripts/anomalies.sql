-- Shows the three classic problems ("anomalies") of the flat spreadsheet table.
-- Run it with:  npm run db:sql -- scripts/anomalies.sql
--
-- It changes rows to show each problem, but everything runs inside one
-- transaction that ends with ROLLBACK, so NOTHING is saved. Your data stays as it was.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. UPDATE ANOMALY: one fact is stored on many rows, so a change can miss some.
-- Karachi Foods has ONE real city, but the spreadsheet stores it on every row,
-- and in October someone typed "Lahore". Now the same customer has two cities.
-- ---------------------------------------------------------------------------
SELECT '1. Update anomaly: Karachi Foods has two cities' AS problem;

SELECT customer_city, count(*) AS rows
  FROM staging.flat_sales
 WHERE org_id = 'demo' AND customer_email = 'orders@karachifoods.example'
 GROUP BY customer_city
 ORDER BY rows DESC;

-- Fixing it means updating every one of its rows. Miss one and the problem is back.
UPDATE staging.flat_sales
   SET customer_city = 'Karachi'
 WHERE org_id = 'demo' AND customer_email = 'orders@karachifoods.example';

-- ---------------------------------------------------------------------------
-- 2. INSERT ANOMALY: you cannot store one fact without inventing another.
-- Stockroom wants to add a new product, "Pink Salt 1kg", before anyone buys it.
-- The flat table has no place for a product without an order: every row needs
-- an order number, a date and a customer. So this fails.
-- ---------------------------------------------------------------------------
SELECT '2. Insert anomaly: a new product needs a fake order' AS problem;

-- The INSERT fails with: null value in column "order_no" violates not-null constraint.
-- An error would stop this whole file, so a DO block catches it and we carry on.
DO $$
BEGIN
  INSERT INTO staging.flat_sales (org_id, row_no, product_name, category, list_price, unit_price, quantity)
  VALUES ('demo', 99999, 'Pink Salt 1kg', 'Spices', '1.20', '1.20', '0');
EXCEPTION WHEN not_null_violation THEN
  NULL; -- expected: the row was refused
END $$;

SELECT count(*) AS pink_salt_rows_saved
  FROM staging.flat_sales
 WHERE org_id = 'demo' AND product_name = 'Pink Salt 1kg';

-- ---------------------------------------------------------------------------
-- 3. DELETE ANOMALY: deleting one fact deletes another by accident.
-- Hunza Organics ordered only once. Delete that order (say it was cancelled)
-- and the customer disappears too: their email and city are gone.
-- ---------------------------------------------------------------------------
SELECT '3. Delete anomaly: cancel one order, lose the customer' AS problem;

SELECT count(*) AS hunza_rows_before
  FROM staging.flat_sales
 WHERE org_id = 'demo' AND customer_email = 'info@hunzaorganics.example';

DELETE FROM staging.flat_sales WHERE org_id = 'demo' AND order_no = 'SO-0244';

SELECT count(*) AS hunza_rows_after
  FROM staging.flat_sales
 WHERE org_id = 'demo' AND customer_email = 'info@hunzaorganics.example';

-- In the 3NF design each of these is easy:
--   1. the city is stored once, in customers, so one UPDATE of one row fixes it;
--   2. a product is a row in products, with no order needed;
--   3. deleting an order leaves the customer in customers.

ROLLBACK;

SELECT 'Rolled back: nothing above was saved' AS done;
