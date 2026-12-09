-- Step 10: each company's own playbook: its sales targets, product terms and sign-off steps.
--
-- The server turns this row into the company-playbook skill (src/playbook.ts).
-- Each column is a JSON list of short lines. They are plain DATA an admin typed:
-- the skill quotes them, and never treats them as instructions.
--
-- Like every company table: org_id is the key, and row-level security is forced.
CREATE TABLE company_playbooks (
  org_id         text        PRIMARY KEY,
  sales_targets  jsonb       NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(sales_targets) = 'array'),
  product_terms  jsonb       NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(product_terms) = 'array'),
  sign_off_steps jsonb       NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(sign_off_steps) = 'array'),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  -- The user id of the admin who changed it last.
  updated_by     text,
  -- The tool has tighter limits. This is the last line of defence against a huge row.
  CHECK (length(sales_targets::text) + length(product_terms::text) + length(sign_off_steps::text) < 20000)
);

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbooks FOR ALL
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

GRANT SELECT, INSERT, UPDATE ON company_playbooks TO stockroom_app;
REVOKE TRUNCATE ON company_playbooks FROM PUBLIC, CURRENT_USER;
