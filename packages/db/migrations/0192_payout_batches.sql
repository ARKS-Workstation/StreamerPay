-- Only the part of `stream/payouts` that the emails of M2.23 and M4.7 need. Its own file takes this one's place.
DO $$
DECLARE
  rule text;
BEGIN
  SELECT pg_get_expr(conbin, conrelid) INTO STRICT rule FROM pg_constraint
  WHERE conname = 'messages_cancel_reason_check' AND conrelid = 'messages'::regclass;
  ALTER TABLE messages DROP CONSTRAINT messages_cancel_reason_check;
  EXECUTE format(
    'ALTER TABLE messages ADD CONSTRAINT messages_cancel_reason_check CHECK ((%s) OR cancel_reason = %L)',
    rule, 'overtaken'
  );
END
$$;
