-- Step 15: business events (MCP Events extension), kept in an "outbox".
--
-- An event is written in the SAME transaction as the change that caused it (a new order).
-- So an order that is rolled back never has an event, and an order that is saved always has
-- one, even if sending it fails afterwards. After the commit, a queue message asks the Worker
-- to send the new rows to the apps that subscribed by webhook (published_at is then set).
-- Apps that poll, and the list_recent_events tool, read this table directly.
CREATE TABLE events (
  org_id       text        NOT NULL,
  -- The order of events in this database. Poll cursors are built from it.
  seq          bigint      GENERATED ALWAYS AS IDENTITY,
  -- The event's own id. An app that receives an event twice ignores the copy.
  event_id     uuid        NOT NULL DEFAULT gen_random_uuid(),
  name         text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  -- Small, and never full personal data: ids, totals and a customer's name, no email.
  data         jsonb       NOT NULL,
  -- The business fact behind it: 'order:SO-0245' or 'threshold:2026-12'. The unique key below
  -- makes a second write of the same fact do nothing: one threshold event per month at most.
  fact         text        NOT NULL,
  -- Who caused it.
  user_id      text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- When it was handed to the webhook queue. NULL = not yet.
  published_at timestamptz,
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id),
  UNIQUE (org_id, fact)
);
CREATE INDEX events_name_idx ON events (org_id, name, seq);
CREATE INDEX events_unpublished_idx ON events (org_id, seq) WHERE published_at IS NULL;

ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON events FOR ALL
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- The connector may add an event and mark it published. It may not delete one.
GRANT SELECT, INSERT, UPDATE ON events TO stockroom_app;
REVOKE TRUNCATE ON events FROM PUBLIC, CURRENT_USER;
