-- M2 review: a code that a founder gave to the channel whose name it is (plan 13, P13; Creator Terms 6.7).
-- What was fraud, or its former owner's own purchase, stays on the code and is no sale of the new owner's:
-- they are not held for it, and earn nothing on it.

-- Since when the present owner has the code. Null for the first one, who has had it from the start.
ALTER TABLE creator_codes ADD COLUMN owned_since timestamptz;
--> statement-breakpoint
UPDATE creator_codes k SET owned_since = moved.at
FROM (
  SELECT DISTINCT ON (entity) entity, at FROM audit_log WHERE action = 'code.reassign'
  ORDER BY entity, at DESC, id DESC
) moved
WHERE moved.entity = 'creator_code:' || k.id::text;
--> statement-breakpoint
GRANT UPDATE (owned_since) ON creator_codes TO sp_definer;
--> statement-breakpoint
GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint

-- As in 0007, and it writes down since when.
CREATE OR REPLACE FUNCTION reassign_code(p_code uuid, p_new_creator uuid, p_reason text, p_founder uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  previous creator_codes%ROWTYPE;
  now_primary boolean;
BEGIN
  PERFORM definer_preconditions(p_reason, p_founder);
  -- Shared with setting an order's attribution to credited (orders_attribution_fixed).
  PERFORM pg_advisory_xact_lock(hashtextextended('code:' || p_code::text, 0));
  SELECT * INTO previous FROM creator_codes WHERE id = p_code FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no code %', p_code USING ERRCODE = 'check_violation';
  END IF;
  IF previous.creator_id = p_new_creator THEN
    RAISE EXCEPTION 'the code already belongs to that creator' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM orders WHERE creator_code_id = p_code
             AND (attribution = 'credited' OR (attribution IS NULL AND paid_at IS NOT NULL))) THEN
    RAISE EXCEPTION 'a code can be reassigned only before it has any credited sale (P13)'
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE creator_codes
  SET creator_id = p_new_creator,
      owned_since = now(),
      is_primary = NOT EXISTS (SELECT 1 FROM creator_codes WHERE creator_id = p_new_creator AND is_primary)
  WHERE id = p_code
  RETURNING is_primary INTO now_primary;
  INSERT INTO audit_log (actor, action, entity, before, after, reason)
  VALUES ('founder:' || p_founder, 'code.reassign', 'creator_code:' || p_code,
          jsonb_build_object('creator_id', previous.creator_id, 'code', previous.code, 'is_primary', previous.is_primary),
          jsonb_build_object('creator_id', p_new_creator, 'code', previous.code, 'is_primary', now_primary),
          p_reason);
END
$$;
--> statement-breakpoint

-- As in 0121, and it credits nobody with a sale from before the code was theirs: the ledger pays whoever
-- has the code now.
CREATE OR REPLACE FUNCTION correct_attribution(p_order uuid, p_to text, p_signs text[], p_reason text, p_founder uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  previous record;
BEGIN
  PERFORM definer_preconditions(p_reason, p_founder);
  SELECT o.attribution, o.attribution_reasons, o.creator_code_id, o.paid_at, k.creator_id, k.owned_since INTO previous
  FROM orders o LEFT JOIN creator_codes k ON k.id = o.creator_code_id
  WHERE o.id = p_order FOR NO KEY UPDATE OF o;
  IF previous.paid_at IS NULL OR previous.creator_code_id IS NULL OR previous.attribution IS NULL THEN
    RAISE EXCEPTION 'only a paid order with a code can be corrected' USING ERRCODE = 'check_violation';
  END IF;
  IF previous.attribution = p_to THEN
    RAISE EXCEPTION 'the order is that already' USING ERRCODE = 'check_violation';
  END IF;
  IF p_to = 'credited' AND previous.paid_at < previous.owned_since THEN
    RAISE EXCEPTION 'the code was somebody else''s when this order was paid' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE orders SET attribution = p_to, attribution_reasons = p_signs WHERE id = p_order;
  INSERT INTO order_corrections (order_id, attribution, was, was_reasons, reason, confirmed_by)
  VALUES (p_order, p_to, previous.attribution, previous.attribution_reasons, p_reason, p_founder);
  INSERT INTO audit_log (actor, action, entity, before, after, reason)
  VALUES ('founder:' || p_founder, 'order.correct', 'order:' || p_order,
          jsonb_build_object('attribution', previous.attribution, 'reasons', previous.attribution_reasons),
          jsonb_build_object('attribution', p_to, 'reasons', p_signs, 'creator', previous.creator_id),
          p_reason);
END
$$;
--> statement-breakpoint
SET LOCAL ROLE sp_migrator;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM sp_definer;
