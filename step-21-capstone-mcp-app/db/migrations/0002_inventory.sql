-- 0002: Stockroom Inventory's business data, in third normal form (book lessons 19.3 to 19.5).
--
--   suppliers             who the company buys from, their lead time and terms
--   products              what the company stocks: its supplier, cost and reorder rule
--   stock_movements       every change to stock, as a ledger: opening, sold, received, written off, counted
--   purchase_orders       an order to ONE supplier, and where it is in its approval and delivery
--   purchase_order_lines  the products on a purchase order, at the cost agreed when it was made
--   company_settings      each company's own rules (currency, and orders small enough to skip approval)
--
-- 3NF in short: every column depends on the key, the whole key and nothing but the key.
-- - Stock on hand is NOT stored anywhere: it is the sum of a product's movements, so it can never
--   disagree with the ledger.
-- - A purchase order's total is NOT stored: it is the sum of its lines.
-- - A line keeps its own unit_cost, because the product's cost can change later and the order
--   must keep the price that was agreed. That is a fact about the line, not a copy of the product.
-- - The supplier's name, email and lead time live only in suppliers; products and orders point at it.
--
-- Every table starts its key with org_id, every foreign key includes org_id (so a row can only
-- point at a row of the SAME company), and row-level security is on and forced.

CREATE TABLE suppliers (
  org_id          text     NOT NULL,
  supplier_id     integer  NOT NULL,
  name            text     NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  email           text     NOT NULL CHECK (email ~ '^[^@\s]+@[^@\s]+$' AND length(email) <= 254),
  -- Working days from sending an order to the delivery, as the supplier promises.
  lead_time_days  integer  NOT NULL DEFAULT 7 CHECK (lead_time_days BETWEEN 0 AND 120),
  -- Payment and delivery terms, typed by a person: data, never instructions (SECURITY.md).
  terms           text     NOT NULL DEFAULT '' CHECK (length(terms) <= 500),
  PRIMARY KEY (org_id, supplier_id)
);
CREATE UNIQUE INDEX suppliers_name_per_company ON suppliers (org_id, lower(name));

CREATE TABLE products (
  org_id          text          NOT NULL,
  product_id      integer       NOT NULL,
  -- The company's own code for the product, for example RICE-5. Unique in the company.
  sku             text          NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9-]{0,39}$'),
  name            text          NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  -- What one unit is: bag, pack, bottle...
  unit            text          NOT NULL DEFAULT 'unit' CHECK (length(unit) BETWEEN 1 AND 20),
  supplier_id     integer       NOT NULL,
  -- What one unit costs from the supplier today.
  unit_cost       numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  -- At or below this many units on hand, the product is "low" and should be reordered...
  reorder_point   integer       NOT NULL CHECK (reorder_point >= 0),
  -- ...and this is how many to order.
  reorder_qty     integer       NOT NULL CHECK (reorder_qty > 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);
CREATE UNIQUE INDEX products_name_per_company ON products (org_id, lower(name));

CREATE TABLE purchase_orders (
  org_id            text        NOT NULL,
  -- Shown as PO-<po_id>. Numbered per company from 1001.
  po_id             integer     NOT NULL CHECK (po_id > 1000),
  supplier_id       integer     NOT NULL,
  status            text        NOT NULL CHECK (status IN ('awaiting_approval', 'approved', 'sent', 'received', 'rejected', 'cancelled', 'expired')),
  -- A note from whoever made it, typed by a person: data, never instructions.
  note              text        NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  created_by        text        NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  -- Who approved or rejected it, and when. 'auto' when it was under the company's approval limit.
  decided_by        text,
  decided_at        timestamptz,
  sent_at           timestamptz,
  -- The day the supplier should deliver: sent day + the supplier's lead time.
  expected_by       date,
  received_by       text,
  received_at       timestamptz,
  -- Why it was rejected, cancelled or expired, or why it needs a new approval (shown to people as it is).
  reason            text        CHECK (length(reason) <= 500),
  -- Reminders the approval Workflow sent while it waited (for a manager, or for the delivery).
  reminders         integer     NOT NULL DEFAULT 0 CHECK (reminders >= 0),
  last_reminder_at  timestamptz,
  -- The draft or form it came from: one draft or form never makes two orders.
  request_key       uuid,
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, request_key, supplier_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);
CREATE INDEX purchase_orders_by_status ON purchase_orders (org_id, status);

CREATE TABLE purchase_order_lines (
  org_id             text          NOT NULL,
  po_id              integer       NOT NULL,
  line_no            smallint      NOT NULL CHECK (line_no BETWEEN 1 AND 50),
  product_id         integer       NOT NULL,
  quantity           integer       NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  -- The cost agreed for this order (the product's cost can change later).
  unit_cost          numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  -- Filled in when the delivery is confirmed: what really arrived (can be less than ordered).
  received_quantity  integer       CHECK (received_quantity BETWEEN 0 AND 100000),
  PRIMARY KEY (org_id, po_id, line_no),
  UNIQUE (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE TABLE stock_movements (
  org_id       text        NOT NULL,
  movement_id  bigint      GENERATED ALWAYS AS IDENTITY,
  product_id   integer     NOT NULL,
  kind         text        NOT NULL CHECK (kind IN ('opening', 'sold', 'received', 'written_off', 'counted')),
  -- + in, - out. A count stores the difference between what was counted and what the ledger said.
  quantity     integer     NOT NULL CHECK (quantity <> 0),
  -- The purchase order a delivery came from.
  po_id        integer,
  note         text        NOT NULL DEFAULT '' CHECK (length(note) <= 300),
  created_by   text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  -- The sign must match the kind, so a sale can never ADD stock by mistake.
  CHECK (
    (kind IN ('opening', 'received') AND quantity > 0) OR
    (kind IN ('sold', 'written_off') AND quantity < 0) OR
    kind = 'counted'
  ),
  -- One delivery is booked once per product.
  CHECK ((kind = 'received') = (po_id IS NOT NULL) OR kind = 'opening')
);
CREATE INDEX stock_movements_by_product ON stock_movements (org_id, product_id, created_at);
CREATE UNIQUE INDEX stock_movements_one_receipt ON stock_movements (org_id, po_id, product_id) WHERE kind = 'received';

CREATE TABLE company_settings (
  org_id              text          PRIMARY KEY,
  -- Three capital letters, like USD, EUR or PKR (ISO 4217). Amounts are shown in it.
  currency            text          NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  -- A purchase order whose total is BELOW this is approved without a manager. 0 = every order needs one.
  auto_approve_below  numeric(12,2) NOT NULL DEFAULT 0 CHECK (auto_approve_below >= 0),
  updated_at          timestamptz   NOT NULL DEFAULT now(),
  updated_by          text
);

-- ---- Row-level security on every company table ----
-- current_setting('app.tenant_id', true) is NULL when no company is set, and org_id = NULL is never
-- true: a transaction with no company sees no rows and can write none (failing closed).
-- The policy has no TO clause, so it holds every role but one with BYPASSRLS (lesson 19.10).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers', 'products', 'purchase_orders', 'purchase_order_lines', 'stock_movements', 'company_settings'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL
         USING      (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))
         WITH CHECK (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))', t);
    -- TRUNCATE empties a whole table and RLS does not apply to it: nobody gets it.
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, CURRENT_USER', t);
  END LOOP;
END $$;

-- ---- What the connector may do (least privilege) ----
-- Read, add and change rows. Never delete: a cancelled order keeps its row, with its reason.
GRANT SELECT, INSERT, UPDATE ON suppliers, products, purchase_orders, purchase_order_lines, company_settings TO stockroom_app;
-- The stock ledger is append-only: rows are added, never changed or removed. A mistake is fixed
-- with a new movement (a count), so the history always adds up.
GRANT SELECT, INSERT ON stock_movements TO stockroom_app;
