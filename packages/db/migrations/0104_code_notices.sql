-- A founder moved a streamer's code to the channel whose name it is, and they have another one now
-- (Creator Terms 6.8): a notice of its own kind, since they have links to swap. The rule grows by it
-- as it stands, since others add to it too.
DO $$
DECLARE
  rule text;
BEGIN
  SELECT pg_get_expr(conbin, conrelid) INTO STRICT rule FROM pg_constraint
  WHERE conname = 'account_notices_kind_check' AND conrelid = 'account_notices'::regclass;
  ALTER TABLE account_notices DROP CONSTRAINT account_notices_kind_check;
  EXECUTE format(
    'ALTER TABLE account_notices ADD CONSTRAINT account_notices_kind_check CHECK ((%s) OR kind = %L)',
    rule, 'code'
  );
END
$$;
