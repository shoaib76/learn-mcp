-- 0001: the connector role (book lessons 19.8 to 19.10).
--
-- Stockroom Inventory is a new product on a new Neon project, so its migrations start again at 0001.
-- Two roles, as in the sales server:
--   the OWNER role (neondb_owner on Neon) runs these migrations and the scripts. It owns the
--     tables. It never serves a request.
--   the CONNECTOR role, stockroom_app, is the ONLY role the Worker uses. It can read and write
--     business rows, but it cannot change the schema, and it cannot skip row-level security.
--
-- The role is made here, in SQL, not in the Neon dashboard: roles made in a hosting dashboard may
-- get BYPASSRLS (book lesson 19.8). It starts with NOLOGIN and no password. `npm run db:app-role`
-- gives it a random password, per branch, and saves it in .dev.vars, so no password is ever in git.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
$$;

-- If the role already existed, refuse to go on when it could skip RLS. (On Neon the owner is not a
-- superuser, so it could not switch SUPERUSER off itself.)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app' AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'The role stockroom_app exists already and can skip row-level security. Drop it, then run the migrations again.';
  END IF;
END
$$;

-- It may use the schema, but not create anything in it.
GRANT USAGE ON SCHEMA public TO stockroom_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC, stockroom_app;

-- Postgres lets EVERY role run a new function unless told otherwise. From now on, functions the
-- owner makes are for the owner only, unless a migration grants one by name.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
