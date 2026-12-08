-- Roles (plan 3.6, 4.2; docs/db.md). Roles are cluster-wide, so this migration is idempotent and
-- safe when several databases in one cluster run it at the same time (as the tests do).
--   sp_migrator  owns every table, view, sequence and trigger; migrations run as this role.
--   sp_app       the role the web, api and worker services act as. It can read and write data
--                where a migration allows it, and can never create or change objects.
--   sp_definer   owns SECURITY DEFINER functions, the only path for changes sp_app may not make
--                directly (referral corrections, code reassignment).
-- All three are NOLOGIN. Deployment creates login users that are members of them (docs/db.md).
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['sp_migrator', 'sp_app', 'sp_definer'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      BEGIN
        EXECUTE format('CREATE ROLE %I NOLOGIN', role_name);
      EXCEPTION WHEN duplicate_object OR unique_violation THEN
        NULL; -- created by a concurrent migration in another database
      END;
    END IF;
  END LOOP;
END
$$;

-- The user running migrations must be able to act as the owner roles: become them (SET) and
-- use their privileges (USAGE), not merely hold them. On PostgreSQL 16 a non-superuser admin with
-- CREATEROLE (DigitalOcean's doadmin) that creates a role gets only ADMIN OPTION on it, with
-- INHERIT and SET off, so membership alone is not enough. A superuser has all of this already.
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['sp_migrator', 'sp_definer'] LOOP
    IF NOT (pg_has_role(current_user, role_name, 'SET') AND pg_has_role(current_user, role_name, 'USAGE')) THEN
      BEGIN
        EXECUTE format('GRANT %I TO %I WITH INHERIT TRUE, SET TRUE', role_name, current_user);
      EXCEPTION WHEN duplicate_object OR unique_violation THEN
        NULL; -- granted by a concurrent migration in another database
      END;
    END IF;
  END LOOP;
END
$$;

-- Nobody but the owner creates objects in the public schema.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO sp_migrator;
GRANT USAGE ON SCHEMA public TO sp_app, sp_definer;

-- Tables the owner creates are readable and writable by the application by default. Tables that
-- must be append-only or locked revoke UPDATE and DELETE in their own migration (plan 4.2).
ALTER DEFAULT PRIVILEGES FOR ROLE sp_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO sp_app;
ALTER DEFAULT PRIVILEGES FOR ROLE sp_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO sp_app;
-- Functions are not callable by everyone by default; each migration grants EXECUTE as needed.
ALTER DEFAULT PRIVILEGES FOR ROLE sp_migrator IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE sp_definer IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
-- sp_definer may create its functions in public, but nothing else.
GRANT CREATE ON SCHEMA public TO sp_definer;
