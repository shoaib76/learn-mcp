-- Step 12: bulk imports of orders, done in the background by a queue.
--
-- imports      one row per file a user sent in
-- import_rows  how each row of that file ended: an order number, or a problem
--
-- A queue can deliver the same message twice. The primary key of import_rows (company,
-- import, row) is what makes that harmless: a row that is already here is
-- not done again. The counts are never stored, only counted, so they cannot drift.
CREATE TABLE imports (
  org_id     text        NOT NULL,
  import_id  uuid        NOT NULL,
  -- The user who started it. The consumer checks that they STILL may import.
  user_id    text        NOT NULL,
  -- A fingerprint of the file, so the same file is not imported twice by mistake.
  file_hash  text        NOT NULL,
  rows_total integer     NOT NULL CHECK (rows_total BETWEEN 1 AND 10000),
  -- running   rows are still waiting in the queue
  -- finished  every row has ended, well or badly
  -- refused   stopped, because the user may no longer import
  -- failed    stopped, because the rows never reached the queue, or got lost there
  status     text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'finished', 'refused', 'failed')),
  reason     text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id)
);
CREATE INDEX imports_user_idx ON imports (org_id, user_id, created_at DESC);

CREATE TABLE import_rows (
  org_id    text    NOT NULL,
  import_id uuid    NOT NULL,
  -- The line in the file. The header is line 1.
  row_no    integer NOT NULL CHECK (row_no > 1),
  order_no  text,
  problem   text    CHECK (length(problem) <= 500),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id),
  -- Exactly one of the two: it worked, or it did not.
  CHECK ((order_no IS NULL) <> (problem IS NULL))
);

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON imports FOR ALL
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON import_rows FOR ALL
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- A row's result is written once and never changed, so there is no UPDATE on import_rows.
GRANT SELECT, INSERT, UPDATE ON imports TO stockroom_app;
GRANT SELECT, INSERT ON import_rows TO stockroom_app;
REVOKE TRUNCATE ON imports, import_rows FROM PUBLIC, CURRENT_USER;
