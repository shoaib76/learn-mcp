-- 0002 (D1): the tenant directory. One row per company that is NOT on the
-- default plan. A company with no row here is "shared": its rows live in the
-- shared Neon database, kept apart from other companies by row-level security.
--
-- It lives in D1, next to the companies and memberships, because the server
-- must know WHERE a company's data is before it can open that database.
-- resolveTenant (src/tenant.ts) reads it in the same query as the membership.
--
-- database_binding is the name of a Hyperdrive binding in cloudflare.config.ts,
-- never a connection string, and the Worker accepts only names on its own
-- list (src/tenant-databases.ts).
CREATE TABLE tenants (
  org_id           TEXT NOT NULL PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  tier             TEXT NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  database_binding TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- A dedicated company always names its database; a shared one never does.
  CHECK ((tier = 'shared' AND database_binding IS NULL) OR (tier = 'dedicated' AND database_binding IS NOT NULL))
);
