-- Step 9: an order form can be saved only once.
--
-- Each order form gets a random id. create_order stores it here as request_key. If the same
-- form is saved again (a double click, a lost connection, a chat opened again later), the
-- server finds the order it already saved instead of recording a second one.
-- Orders that did not come from a form have no key.
ALTER TABLE orders ADD COLUMN request_key text;
CREATE UNIQUE INDEX orders_request_key ON orders (org_id, request_key) WHERE request_key IS NOT NULL;
