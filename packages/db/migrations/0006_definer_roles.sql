-- sp_migrator creates the SECURITY DEFINER functions as sp_definer (0007), so it must be able to act
-- as that role. Like 0000_roles this runs as the connecting user and is idempotent, because roles are
-- cluster-wide and several databases in one cluster may migrate at the same time.
DO $$
BEGIN
  IF NOT pg_has_role('sp_migrator', 'sp_definer', 'MEMBER') THEN
    BEGIN
      GRANT sp_definer TO sp_migrator;
    EXCEPTION WHEN duplicate_object OR unique_violation THEN
      NULL; -- granted by a concurrent migration in another database
    END;
  END IF;
END
$$;
--> statement-breakpoint

-- Functions are not callable by everyone by default. 0000_roles tried this with IN SCHEMA public,
-- but per-schema default privileges can only add to the global defaults, never take away, so the
-- revoke had no effect. The global form does; 0007 revokes what was already granted.
ALTER DEFAULT PRIVILEGES FOR ROLE sp_migrator REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES FOR ROLE sp_definer REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
