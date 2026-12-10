-- Step 13: yearly sales reports, made by a Cloudflare Workflow.
--
-- Cloudflare forgets a finished run after 3 days on the free plan, so what matters is kept
-- here: how the run is going, the finished report, and who approved it.
CREATE TABLE reports (
  org_id       text        NOT NULL,
  -- Also the id of the Workflow run.
  report_id    uuid        NOT NULL,
  -- The user who started it. The Workflow checks that they STILL are a member.
  user_id      text        NOT NULL,
  year         integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  -- running    the report is being made
  -- waiting    the report is ready, and waits for an admin's approval
  -- published  approved: everyone in the company may read it
  -- refused    stopped, because someone lost the right to do this
  -- expired    nobody approved it in time
  -- failed     stopped by an error
  status       text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'waiting', 'published', 'refused', 'expired', 'failed')),
  step         text        NOT NULL DEFAULT 'Waiting to start',
  report       jsonb,
  reason       text,
  approved_by  text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  PRIMARY KEY (org_id, report_id),
  -- A report that waits or is published is really there, and a published one was approved by someone.
  CHECK (status NOT IN ('waiting', 'published') OR report IS NOT NULL),
  CHECK (status <> 'published' OR (approved_by IS NOT NULL AND published_at IS NOT NULL))
);
CREATE INDEX reports_user_idx ON reports (org_id, user_id, created_at DESC);

ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reports FOR ALL
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

GRANT SELECT, INSERT, UPDATE ON reports TO stockroom_app;
REVOKE TRUNCATE ON reports FROM PUBLIC, CURRENT_USER;
