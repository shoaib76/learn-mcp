-- 0008: each company's own settings (book lesson 19.11: per-company rules
-- without per-company code).
--
-- One row per company. A company with no row yet uses the defaults below.
-- The tools get_company_settings and update_company_settings read and write
-- it; Workers KV keeps a copy for a few minutes under org:<orgId>:settings.
--
-- Like every company table: org_id is the key, row-level security is on and
-- forced, and the same policy for all roles shows only the company set for
-- the transaction. This migration runs on EVERY tenant database (the shared
-- one and each dedicated one), so the tools work the same on both.

CREATE TABLE company_settings (
  org_id                  text          PRIMARY KEY,
  -- Three capital letters, like USD, EUR or PKR (ISO 4217).
  currency                text          NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  -- The month the company's financial year starts: 1 = January ... 12 = December.
  fiscal_year_start_month integer       NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- A sales target the company cares about, for example a monthly goal.
  sales_threshold         numeric(12,2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  -- The user id of the admin who changed it last.
  updated_by              text
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings FOR ALL
  USING      (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- The connector may read, add and change a row. It may not delete one, and
-- nobody may TRUNCATE (row-level security does not stop TRUNCATE).
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
REVOKE TRUNCATE ON company_settings FROM PUBLIC, CURRENT_USER;
