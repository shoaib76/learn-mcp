-- 0003: plans and billing (the self-serve billing extra, the same design as step 20).
--
--   plans               the three plans and their monthly limits (the same rows for everyone)
--   company_billing     each company's plan and its Stripe customer and subscription
--   checkout_sessions   every Stripe Checkout the server started, recorded against the company
--   stripe_events       every Stripe event already applied, so each one changes the plan once
--
-- Stripe's webhook arrives with no signed-in user, so no company is set for its transaction and
-- forced row-level security shows it nothing. Two narrow functions below are its only way in:
-- each takes a Stripe id and returns ONLY the company it was recorded against.

CREATE TABLE plans (
  id                text          PRIMARY KEY CHECK (id IN ('free', 'team', 'business')),
  name              text          NOT NULL,
  price_usd         numeric(8,2)  NOT NULL CHECK (price_usd >= 0),
  -- Tool calls a company may make each calendar month (UTC).
  monthly_calls     integer       NOT NULL CHECK (monthly_calls > 0),
  -- The Stripe Price's lookup key (scripts/stripe-setup.ts makes it). NULL for the free plan.
  stripe_lookup_key text          UNIQUE,
  sort              integer       NOT NULL
);

INSERT INTO plans (id, name, price_usd, monthly_calls, stripe_lookup_key, sort) VALUES
  ('free',     'Free',        0,   300, NULL,                          1),
  ('team',     'Team',       49,  5000, 'inventory_team_monthly',      2),
  ('business', 'Business',  149, 25000, 'inventory_business_monthly',  3);

-- Plans hold no company data: everyone may read them, nobody but the owner may change them.
GRANT SELECT ON plans TO stockroom_app;
REVOKE TRUNCATE ON plans FROM PUBLIC, CURRENT_USER;

CREATE TABLE company_billing (
  org_id                 text        PRIMARY KEY,
  plan_id                text        NOT NULL DEFAULT 'free' REFERENCES plans(id),
  -- Stripe's word for the subscription: active, past_due, canceled, ... ('none' = never paid).
  status                 text        NOT NULL DEFAULT 'none',
  stripe_customer_id     text,
  stripe_subscription_id text        UNIQUE,
  -- When Stripe made the event we applied last. An OLDER event arriving later is ignored.
  stripe_event_at        timestamptz,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE checkout_sessions (
  org_id       text        NOT NULL,
  session_id   text        NOT NULL UNIQUE,
  -- The plan the company's owner or admin chose. The webhook uses THIS, never Stripe's metadata.
  plan_id      text        NOT NULL REFERENCES plans(id),
  created_by   text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (org_id, session_id)
);

CREATE TABLE stripe_events (
  org_id       text        NOT NULL,
  event_id     text        NOT NULL,
  type         text        NOT NULL,
  created_at   timestamptz NOT NULL,
  -- applied, or ignored_old (older than the change already applied)
  outcome      text        NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['company_billing', 'checkout_sessions', 'stripe_events'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL
         USING      (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))
         WITH CHECK (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))', t);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, CURRENT_USER', t);
  END LOOP;
END $$;

-- The record of what was paid for: read and written, never deleted.
GRANT SELECT, INSERT, UPDATE ON company_billing, checkout_sessions, stripe_events TO stockroom_app;

-- ---- The webhook's two narrow lookups ----
-- SECURITY DEFINER: they run as the owner, but return one company id and nothing more, and only
-- for an exact Stripe id. search_path is fixed so nobody can swap a table under them.
CREATE FUNCTION billing_company_for_checkout(p_session_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$ SELECT org_id FROM checkout_sessions WHERE session_id = p_session_id $$;

CREATE FUNCTION billing_company_for_subscription(p_subscription_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$ SELECT org_id FROM company_billing WHERE stripe_subscription_id = p_subscription_id $$;

REVOKE EXECUTE ON FUNCTION billing_company_for_checkout(text), billing_company_for_subscription(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_company_for_checkout(text), billing_company_for_subscription(text) TO stockroom_app;
