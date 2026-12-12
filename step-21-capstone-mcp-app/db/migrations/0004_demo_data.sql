-- 0004: sample data for a small distributor, and copy_demo_data(), which gives a company its own copy.
--
-- The rows below belong to the made-up company 'demo'. No real person is in it, so nobody sees
-- them. `npm run db:seed -- you@example.com` copies them into your own company (owner only).
--
-- Six suppliers, 24 products, an opening count 13 weeks ago, 13 weeks of sales, and one purchase
-- order that was delivered 30 days ago. Some products end below their reorder point on purpose,
-- so the stock table and the reorder form have something to show.

SELECT set_config('app.tenant_id', 'demo', true);

INSERT INTO suppliers (org_id, supplier_id, name, email, lead_time_days, terms) VALUES
  ('demo', 1, 'Punjab Rice Mills',     'orders@punjabrice.example',  5,  'Net 30. Free delivery over 50 bags.'),
  ('demo', 2, 'Karachi Spice Co.',     'orders@karachispice.example', 7, 'Net 15. 2% off when paid within 7 days.'),
  ('demo', 3, 'Indus Oils',            'sales@indusoils.example',    4,  'Cash on delivery.'),
  ('demo', 4, 'Lahore Tea House',      'orders@lahoretea.example',   10, 'Net 30.'),
  ('demo', 5, 'Margalla Dry Fruits',   'hello@margalla.example',     14, '50% in advance, the rest on delivery.'),
  ('demo', 6, 'Clean & Co Supplies',   'orders@cleanco.example',     3,  'Net 7.');

-- on_hand: what the ledger will add up to today. sold_13w: units sold in the last 13 weeks.
CREATE TEMP TABLE demo_stock (product_id int, sku text, name text, unit text, supplier_id int, unit_cost numeric, reorder_point int, reorder_qty int, on_hand int, sold_13w int) ON COMMIT DROP;
INSERT INTO demo_stock VALUES
  (1,  'RICE-5',     'Basmati Rice 5kg',        'bag',    1,  9.50, 40, 100, 152, 182),
  (2,  'RICE-10',    'Basmati Rice 10kg',       'bag',    1, 18.00, 20,  50,  61,  80),
  (3,  'RICE-SELLA', 'Sella Rice 5kg',          'bag',    1,  8.00, 30,  80,  24,  70),
  (4,  'FLOUR-10',   'Wheat Flour 10kg',        'bag',    1,  6.00, 30,  80,  71, 120),
  (5,  'SUGAR-1',    'Sugar 1kg',               'pack',   1,  1.10, 80, 200, 296, 260),
  (6,  'SP-CHILI',   'Red Chili Powder 400g',   'pack',   2,  2.20, 50, 120, 198, 225),
  (7,  'SP-TURM',    'Turmeric Powder 400g',    'pack',   2,  2.00, 40, 100,  69, 110),
  (8,  'SP-GARAM',   'Garam Masala 100g',       'pack',   2,  1.80, 30,  80,  18,  85),
  (9,  'SP-CUMIN',   'Cumin Seeds 200g',        'pack',   2,  2.60, 30,  60,  88,  60),
  (10, 'SP-SAFF',    'Saffron 1g',              'box',    2,  6.50, 10,  20,   0,  24),
  (11, 'OIL-5',      'Cooking Oil 5L',          'bottle', 3, 11.00, 30,  60, 118, 160),
  (12, 'OIL-1',      'Cooking Oil 1L',          'bottle', 3,  2.60, 60, 150, 141, 270),
  (13, 'GHEE-1',     'Desi Ghee 1kg',           'tin',    3,  7.80, 20,  40,  34,  45),
  (14, 'TEA-950',    'Black Tea 950g',          'pack',   4,  6.20, 40, 100,  74, 140),
  (15, 'TEA-GREEN',  'Green Tea 25 bags',       'box',    4,  1.90, 25,  60,  14,  50),
  (16, 'TEA-KASH',   'Kashmiri Tea 250g',       'pack',   4,  4.40, 15,  30,  41,  20),
  (17, 'DF-ALMOND',  'Almonds 500g',            'pack',   5,  7.50, 20,  40,  44,  40),
  (18, 'DF-CASHEW',  'Cashews 500g',            'pack',   5,  8.90, 15,  30,   9,  35),
  (19, 'DF-DATES',   'Dates 1kg',               'box',    5,  4.20, 25,  60,  79,  70),
  (20, 'DF-RAISIN',  'Raisins 500g',            'pack',   5,  2.80, 15,  40,  31,  25),
  (21, 'CL-DISH',    'Dish Soap 1L',            'bottle', 6,  1.40, 40, 120, 101, 130),
  (22, 'CL-BLEACH',  'Bleach 1L',               'bottle', 6,  1.10, 30,  80,  22,  75),
  (23, 'CL-BAGS',    'Rubbish Bags (30 roll)',  'roll',   6,  1.60, 25,  60,  58,  55),
  (24, 'CL-GLOVES',  'Rubber Gloves',           'pair',   6,  0.90, 20,  50,  46,  30);

INSERT INTO products (org_id, product_id, sku, name, unit, supplier_id, unit_cost, reorder_point, reorder_qty)
SELECT 'demo', product_id, sku, name, unit, supplier_id, unit_cost, reorder_point, reorder_qty FROM demo_stock;

-- PO-1001: rice and flour from Punjab Rice Mills, ordered 36 days ago and delivered 30 days ago.
INSERT INTO purchase_orders (org_id, po_id, supplier_id, status, note, created_by, created_at, decided_by, decided_at, sent_at, expected_by, received_by, received_at)
VALUES ('demo', 1001, 1, 'received', 'Monthly rice order', 'demo', now() - interval '36 days', 'demo', now() - interval '36 days',
        now() - interval '36 days', (now() - interval '31 days')::date, 'demo', now() - interval '30 days');
INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost, received_quantity) VALUES
  ('demo', 1001, 1, 1, 100, 9.50, 100),
  ('demo', 1001, 2, 4,  80, 6.00, 80);

-- The opening count, 13 weeks ago: today's stock + what was sold since - what was delivered since.
INSERT INTO stock_movements (org_id, product_id, kind, quantity, note, created_by, created_at)
SELECT 'demo', s.product_id, 'opening',
       s.on_hand + s.sold_13w - coalesce((SELECT sum(l.received_quantity) FROM purchase_order_lines l WHERE l.org_id = 'demo' AND l.product_id = s.product_id), 0),
       'Opening count', 'demo', now() - interval '91 days'
  FROM demo_stock s;

-- The delivery of PO-1001.
INSERT INTO stock_movements (org_id, product_id, kind, quantity, po_id, note, created_by, created_at)
SELECT 'demo', product_id, 'received', received_quantity, 1001, 'Delivery of PO-1001', 'demo', now() - interval '30 days'
  FROM purchase_order_lines WHERE org_id = 'demo' AND po_id = 1001;

-- 13 weeks of sales, one movement per product per week. The weekly amounts add up exactly to sold_13w:
-- each week gets sold_13w / 13, and the first (sold_13w % 13) weeks get one more.
INSERT INTO stock_movements (org_id, product_id, kind, quantity, note, created_by, created_at)
SELECT 'demo', s.product_id, 'sold', -(s.sold_13w / 13 + CASE WHEN w.n <= s.sold_13w % 13 THEN 1 ELSE 0 END),
       'Week ' || w.n || ' sales', 'demo', now() - interval '91 days' + w.n * interval '7 days' - interval '1 day'
  FROM demo_stock s CROSS JOIN generate_series(1, 13) AS w(n)
 WHERE s.sold_13w / 13 + CASE WHEN w.n <= s.sold_13w % 13 THEN 1 ELSE 0 END > 0;

-- ---------------------------------------------------------------------------
-- copy_demo_data(target_org): a copy of the demo company's rows for another company, with every
-- date moved forward so the newest sale is yesterday again. Running it twice does nothing the second time.
-- Owner only (0001 revoked EXECUTE from everyone for new functions).
-- It sets the company itself, as the Worker does, so it works for an owner held to RLS too.
-- ---------------------------------------------------------------------------
CREATE FUNCTION copy_demo_data(target_org text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE shift interval;
BEGIN
  IF target_org IS NULL OR length(trim(target_org)) = 0 OR target_org = 'demo' THEN
    RAISE EXCEPTION 'copy_demo_data needs a real company id, not %', coalesce(target_org, 'NULL');
  END IF;

  PERFORM set_config('app.tenant_id', target_org, true);
  IF EXISTS (SELECT 1 FROM products WHERE org_id = target_org) THEN
    RETURN 0;
  END IF;

  -- 1. Read as the demo company, into temporary tables (private to this connection, no policies).
  PERFORM set_config('app.tenant_id', 'demo', true);
  SELECT now() - (max(created_at) + interval '1 day') INTO shift FROM stock_movements WHERE org_id = 'demo';
  DROP TABLE IF EXISTS d_suppliers, d_products, d_orders, d_lines, d_moves;
  CREATE TEMP TABLE d_suppliers ON COMMIT DROP AS SELECT * FROM suppliers WHERE org_id = 'demo';
  CREATE TEMP TABLE d_products  ON COMMIT DROP AS SELECT * FROM products WHERE org_id = 'demo';
  CREATE TEMP TABLE d_orders    ON COMMIT DROP AS SELECT * FROM purchase_orders WHERE org_id = 'demo';
  CREATE TEMP TABLE d_lines     ON COMMIT DROP AS SELECT * FROM purchase_order_lines WHERE org_id = 'demo';
  CREATE TEMP TABLE d_moves     ON COMMIT DROP AS SELECT * FROM stock_movements WHERE org_id = 'demo';

  -- 2. Write as the target company.
  PERFORM set_config('app.tenant_id', target_org, true);
  INSERT INTO suppliers (org_id, supplier_id, name, email, lead_time_days, terms)
  SELECT target_org, supplier_id, name, email, lead_time_days, terms FROM d_suppliers;
  INSERT INTO products (org_id, product_id, sku, name, unit, supplier_id, unit_cost, reorder_point, reorder_qty)
  SELECT target_org, product_id, sku, name, unit, supplier_id, unit_cost, reorder_point, reorder_qty FROM d_products;
  INSERT INTO purchase_orders (org_id, po_id, supplier_id, status, note, created_by, created_at, decided_by, decided_at, sent_at, expected_by, received_by, received_at)
  SELECT target_org, po_id, supplier_id, status, note, 'sample', created_at + shift, 'sample', decided_at + shift, sent_at + shift,
         (expected_by + shift)::date, 'sample', received_at + shift
    FROM d_orders;
  INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost, received_quantity)
  SELECT target_org, po_id, line_no, product_id, quantity, unit_cost, received_quantity FROM d_lines;
  INSERT INTO stock_movements (org_id, product_id, kind, quantity, po_id, note, created_by, created_at)
  SELECT target_org, product_id, kind, quantity, po_id, note, 'sample', created_at + shift FROM d_moves ORDER BY movement_id;

  DROP TABLE d_suppliers, d_products, d_orders, d_lines, d_moves;
  RETURN (SELECT count(*) FROM products WHERE org_id = target_org);
END;
$$;
