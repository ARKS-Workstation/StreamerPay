-- M2.13: refunds that a buyer's bank could not accept (plan 5.5 step 5, Refund Policy 9.6). The
-- founders agree with the buyer on another way to pay them back, from an item in their queue.

-- Added to the list as it stands, since other migrations add to it as well.
DO $$
DECLARE
  kinds text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO STRICT kinds FROM pg_constraint
  WHERE conrelid = 'founder_queue_items'::regclass AND conname = 'founder_queue_items_kind_check';
  ALTER TABLE founder_queue_items DROP CONSTRAINT founder_queue_items_kind_check;
  EXECUTE 'ALTER TABLE founder_queue_items ADD CONSTRAINT founder_queue_items_kind_check '
    || replace(kinds, 'ARRAY[', 'ARRAY[''failed_refund''::text, ');
END
$$;
