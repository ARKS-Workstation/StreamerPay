-- No application role needs temporary tables, and they are the way to shadow a table name inside
-- a function (0021). Revoked from PUBLIC on this database; the owner keeps the right. Runs as the
-- connecting user (it owns the database), like the other role migrations.
DO $$
BEGIN
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
END
$$;
