-- 0001: load Stockroom's sales spreadsheet exactly as it arrived: one flat table.
--
-- This is the "before" picture. It is NOT a good design, on purpose: every row
-- repeats the customer's name, email and city and the product's name, category
-- and price. Later migrations (0002 to 0004) fix it one normal form at a time.
--
-- It lives in its own schema, `staging`, so the messy table never mixes with
-- the clean tables in `public`.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  -- The company (tenant) that uploaded this spreadsheet. Every business row has one.
  org_id         text    NOT NULL,
  -- The row number in the spreadsheet.
  row_no         integer NOT NULL,
  order_no       text    NOT NULL,
  order_date     date    NOT NULL,
  customer_name  text    NOT NULL,
  customer_email text    NOT NULL,
  customer_city  text    NOT NULL,
  -- Text, not numbers, because a spreadsheet lets people type anything in a cell,
  -- including several products in one cell: "Black Tea 950g, Green Tea 100 bags".
  product_name   text    NOT NULL,
  category       text    NOT NULL,
  list_price     text    NOT NULL,
  unit_price     text    NOT NULL,
  quantity       text    NOT NULL,
  PRIMARY KEY (org_id, row_no)
);

-- A year of sales (December 2025 to November 2026) for the demo company,
-- made by fixed arithmetic so every database gets exactly the same rows.
-- Prices are in US dollars.
WITH customers (id, name, email, city) AS (
  VALUES
    (1,  'Karachi Foods',       'orders@karachifoods.example',      'Karachi'),
    (2,  'Indus Traders',       'buying@industraders.example',      'Hyderabad'),
    (3,  'Lahore Mart',         'ops@lahoremart.example',           'Lahore'),
    (4,  'Margalla Grocers',    'hello@margallagrocers.example',    'Islamabad'),
    (5,  'Peshawar Wholesale',  'sales@peshawarwholesale.example',  'Peshawar'),
    (6,  'Quetta Corner Store', 'owner@quettacorner.example',       'Quetta'),
    (7,  'Multan Fresh',        'team@multanfresh.example',         'Multan'),
    (8,  'Faisal Supplies',     'accounts@faisalsupplies.example',  'Faisalabad'),
    (9,  'Sialkot Superstore',  'buyer@sialkotsuper.example',       'Sialkot'),
    (10, 'Clifton Deli',        'orders@cliftondeli.example',       'Karachi'),
    (11, 'Gulberg Pantry',      'info@gulbergpantry.example',       'Lahore'),
    (12, 'Rawal Retail',        'purchasing@rawalretail.example',   'Rawalpindi')
),
-- new_price: two products got more expensive on 2026-06-01.
products (id, name, category, price, new_price) AS (
  VALUES
    (1,  'Basmati Rice 5kg',           'Rice & Grains',   12.50, 13.75),
    (2,  'Sella Rice 10kg',            'Rice & Grains',   19.00, NULL),
    (3,  'Red Lentils 1kg',            'Rice & Grains',    2.40, NULL),
    (4,  'Chickpeas 1kg',              'Rice & Grains',    2.10, NULL),
    (5,  'Sunflower Oil 5L',           'Cooking Oil',     14.00, 15.20),
    (6,  'Canola Oil 3L',              'Cooking Oil',      9.80, NULL),
    (7,  'Desi Ghee 1kg',              'Cooking Oil',      8.90, NULL),
    (8,  'Black Tea 950g',             'Tea & Beverages',  7.60, NULL),
    (9,  'Green Tea 100 bags',         'Tea & Beverages',  4.25, NULL),
    (10, 'Mango Juice 1L',             'Tea & Beverages',  1.80, NULL),
    (11, 'Red Chilli Powder 400g',     'Spices',           2.95, NULL),
    (12, 'Turmeric 200g',              'Spices',           1.60, NULL),
    (13, 'Garam Masala 100g',          'Spices',           1.90, NULL),
    (14, 'Salted Crisps 30 pack',      'Snacks',           6.50, NULL),
    (15, 'Nimko Mix 1kg',              'Snacks',           4.80, NULL),
    (16, 'Digestive Biscuits 24 pack', 'Snacks',           7.20, NULL)
),
-- 240 orders, spread evenly over the year. Some customers buy far more often:
-- the pick list below names Karachi Foods 4 times out of 20.
orders AS (
  SELECT o,
         'SO-' || lpad(o::text, 4, '0') AS order_no,
         (date '2025-12-01' + ((o - 1) * 365 / 240)) AS order_date,
         (ARRAY[1,1,1,1,2,2,2,3,3,4,4,5,6,7,8,9,10,10,11,12])[1 + (o * 7 + o / 3) % 20] AS customer_id,
         1 + (o * 5) % 3 AS line_count,
         -- Every 9th order got a 10% discount.
         o % 9 = 0 AS discounted
    FROM generate_series(1, 240) AS o
),
lines AS (
  SELECT ord.*, l,
         1 + ((ord.o * 7 + l * 5) % 16) AS product_id,
         1 + ((ord.o * 3 + l * 7) % 12) AS quantity
    FROM orders ord
   CROSS JOIN LATERAL generate_series(1, ord.line_count) AS l
)
INSERT INTO staging.flat_sales
  (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
   product_name, category, list_price, unit_price, quantity)
SELECT 'demo',
       row_number() OVER (ORDER BY li.o, li.l),
       li.order_no, li.order_date, c.name, c.email, c.city,
       p.name, p.category,
       price.list::text,
       (CASE WHEN li.discounted THEN round(price.list * 0.9, 2) ELSE price.list END)::text,
       li.quantity::text
  FROM lines li
  JOIN customers c ON c.id = li.customer_id
  JOIN products p ON p.id = li.product_id
 CROSS JOIN LATERAL (
   SELECT CASE WHEN li.order_date >= date '2026-06-01' AND p.new_price IS NOT NULL
               THEN p.new_price ELSE p.price END AS list
 ) AS price
 ORDER BY li.o, li.l;

-- The mistakes a real spreadsheet collects over a year. These are what the
-- normal forms will fix.

-- 1. For one month, a new sales rep copied the wrong city for Karachi Foods.
--    Now the same customer has two cities.
UPDATE staging.flat_sales
   SET customer_city = 'Lahore'
 WHERE org_id = 'demo'
   AND customer_email = 'orders@karachifoods.example'
   AND order_date BETWEEN date '2026-10-01' AND date '2026-10-31';

-- 2. From August, someone typed Indus Traders' name with "Ltd" on the end.
--    Now the same customer (same email) has two names.
UPDATE staging.flat_sales
   SET customer_name = 'Indus Traders Ltd'
 WHERE org_id = 'demo'
   AND customer_email = 'buying@industraders.example'
   AND order_date >= date '2026-08-01';

-- 3. Three orders were typed with several products in ONE cell, which breaks
--    first normal form. 4. Hunza Organics ordered only once: delete that row
--    and the customer disappears (a delete anomaly).
INSERT INTO staging.flat_sales
  (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
   product_name, category, list_price, unit_price, quantity)
SELECT 'demo', (SELECT max(row_no) FROM staging.flat_sales WHERE org_id = 'demo') + t.n,
       t.order_no, t.order_date, t.customer_name, t.customer_email, t.customer_city,
       t.product_name, t.category, t.list_price, t.unit_price, t.quantity
  FROM (VALUES
    (1, 'SO-0241', date '2026-11-30', 'Margalla Grocers', 'hello@margallagrocers.example', 'Islamabad',
        'Black Tea 950g, Green Tea 100 bags', 'Tea & Beverages, Tea & Beverages', '7.60, 4.25', '7.60, 4.25', '3, 2'),
    (2, 'SO-0242', date '2026-11-30', 'Lahore Mart', 'ops@lahoremart.example', 'Lahore',
        'Turmeric 200g, Garam Masala 100g, Red Chilli Powder 400g', 'Spices, Spices, Spices', '1.60, 1.90, 2.95', '1.60, 1.90, 2.95', '10, 10, 6'),
    (3, 'SO-0243', date '2026-11-30', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi',
        'Basmati Rice 5kg, Sunflower Oil 5L', 'Rice & Grains, Cooking Oil', '13.75, 15.20', '13.75, 15.20', '4, 2'),
    (4, 'SO-0244', date '2026-11-30', 'Hunza Organics', 'info@hunzaorganics.example', 'Gilgit',
        'Green Tea 100 bags', 'Tea & Beverages', '4.25', '4.25', '6')
  ) AS t(n, order_no, order_date, customer_name, customer_email, customer_city,
         product_name, category, list_price, unit_price, quantity);
