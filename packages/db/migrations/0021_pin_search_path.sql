-- Pin search_path on every function the migrations create (M0.25 review). PostgreSQL searches
-- pg_temp first for unqualified table names, so an invoker function reading `founders` or
-- `audit_log` could be shown a temporary table of the same name by the session that fired it.
-- With `public, pg_temp`, pg_temp comes last and is never searched for functions. Every later
-- migration pins its own functions the same way; schema-snapshot and a test check it.
DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND pg_get_userbyid(p.proowner) IN ('sp_migrator', 'sp_definer')
      AND p.proconfig IS NULL
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', fn);
  END LOOP;
END
$$;
