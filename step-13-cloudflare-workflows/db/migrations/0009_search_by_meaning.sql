-- 0009: search by meaning with pgvector (book lessons 19.13 to 19.15).
--
-- pgvector adds one column type, `vector`: a list of numbers (an EMBEDDING)
-- that an AI model makes from a text. Texts that mean nearly the same get nearly
-- the same numbers, so "find the closest list" means "find the closest meaning".
--
--   policy_documents  one row per policy document of a company
--   policy_passages   one row per RULE in it: its line, its text, its embedding
--   products          gets a description, and an embedding of it
--
-- The embeddings sit in the SAME rows as the text and the company, under the
-- same row-level security. So a search by meaning cannot see another company.

CREATE EXTENSION IF NOT EXISTS vector;

-- Migration 0006 took "run any new function" away from everyone. Where that
-- also covers pgvector's own functions (it depends on who owns them), give them
-- back to the connector: the <=> operator in a search is one of them.
-- Only functions that BELONG to the vector extension, never our own.
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure
      FROM pg_proc p
      JOIN pg_depend d    ON d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
      JOIN pg_extension e ON d.refclassid = 'pg_extension'::regclass AND e.oid = d.refobjid
     WHERE e.extname = 'vector' AND NOT has_function_privilege('stockroom_app', p.oid, 'EXECUTE')
  LOOP
    EXECUTE format('GRANT EXECUTE ON ROUTINE %s TO stockroom_app', f);
  END LOOP;
END
$$;

-- ---- Policy documents and their passages ----

CREATE TABLE policy_documents (
  org_id      text        NOT NULL,
  -- A short name made from the title: "Credit terms" -> "credit-terms".
  document_id text        NOT NULL CHECK (length(document_id) BETWEEN 1 AND 100),
  title       text        NOT NULL CHECK (length(trim(title)) > 0),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- The user id of the admin who saved it, or NULL when a script loaded it.
  updated_by  text,
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE policy_passages (
  org_id          text         NOT NULL,
  document_id     text         NOT NULL,
  -- The line in the document where the rule starts. With the document, it is the citation.
  line            integer      NOT NULL CHECK (line > 0),
  content         text         NOT NULL CHECK (length(trim(content)) > 0),
  -- Which model made the embedding. Numbers from two models cannot be compared.
  embedding_model text         NOT NULL,
  -- 1,024 numbers: the length the bge-m3 model returns. Another length is refused.
  embedding       vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_documents FOR ALL
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_passages FOR ALL
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- No UPDATE on passages, on purpose: changing the text without making a new
-- embedding would leave the two out of step. A new version replaces the rows.
GRANT SELECT, INSERT, UPDATE ON policy_documents TO stockroom_app;
GRANT SELECT, INSERT, DELETE ON policy_passages TO stockroom_app;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, CURRENT_USER;

-- An HNSW index finds near neighbours fast in a BIG table, without reading every
-- row. With a few dozen passages Postgres ignores it and reads them all, which is
-- fast and exact (see scripts/explain-search.sql). vector_cosine_ops matches <=>.
CREATE INDEX policy_passages_embedding_idx ON policy_passages USING hnsw (embedding vector_cosine_ops);

-- ---- Product descriptions ----
-- Empty is allowed: a product may have no description, or not be embedded yet.
ALTER TABLE products
  ADD COLUMN description                 text,
  ADD COLUMN description_embedding       vector(1024),
  ADD COLUMN description_embedding_model text,
  ADD CONSTRAINT products_embedding_has_model
    CHECK ((description_embedding IS NULL) = (description_embedding_model IS NULL));

-- One plain sentence for each sample product, for the demo company.
SELECT set_config('app.tenant_id', 'demo', true);
UPDATE products p SET description = d.description
  FROM (VALUES
    ('Basmati Rice 5kg',           'Long, fragrant white rice for biryani and pilau.'),
    ('Sella Rice 10kg',            'Parboiled rice in a big sack that stays firm when cooking for a crowd.'),
    ('Red Lentils 1kg',            'Quick-cooking dried pulses for daal and soup, rich in plant protein.'),
    ('Chickpeas 1kg',              'Dried chickpeas for hummus, chana and salads.'),
    ('Sunflower Oil 5L',           'A large bottle of light oil for deep frying in a busy kitchen.'),
    ('Canola Oil 3L',              'Mild cooking oil low in saturated fat, for everyday frying and baking.'),
    ('Desi Ghee 1kg',              'Traditional clarified butter with a rich taste, for parathas and sweets.'),
    ('Black Tea 950g',             'Strong loose leaf tea with caffeine, for milky chai in the morning.'),
    ('Green Tea 100 bags',         'Light tea bags, a healthy hot drink after a meal.'),
    ('Mango Juice 1L',             'A sweet cold fruit drink that children like in summer.'),
    ('Red Chilli Powder 400g',     'Hot ground chilli that makes a curry spicy.'),
    ('Turmeric 200g',              'Yellow ground spice that gives curry its colour.'),
    ('Garam Masala 100g',          'A warm mix of ground spices to finish a curry.'),
    ('Salted Crisps 30 pack',      'Thirty small bags of crunchy potato chips for lunch boxes and parties.'),
    ('Nimko Mix 1kg',              'A crunchy savoury mix of fried lentils and nuts to serve guests with tea.'),
    ('Digestive Biscuits 24 pack', 'Plain wholewheat cookies for dipping in a cup of tea.')
  ) AS d (name, description)
 WHERE p.org_id = 'demo' AND p.name = d.name;

-- copy_demo_data, as in 0007, now copying the product descriptions too.
-- (Not the embeddings: `npm run embed` makes those for each company.)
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

  INSERT INTO products (org_id, product_id, category_id, name, list_price, description)
  SELECT target_org, product_id, category_id, name, list_price, description FROM demo_products;

  INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date)
  SELECT target_org, order_id, order_no, customer_id, order_date FROM demo_orders;

  INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
  SELECT target_org, order_id, line_no, product_id, quantity, unit_price FROM demo_items;

  DROP TABLE demo_flat, demo_categories, demo_customers, demo_products, demo_orders, demo_items;

  RETURN (SELECT count(*) FROM orders WHERE org_id = target_org);
END;
$$;
