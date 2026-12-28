-- Last review: a code moves only once nobody can have paid with it without our knowing (plan 13, P13;
-- Creator Terms 6.7). Whoever had the code when somebody paid with it has that sale, and Stripe's message
-- about the payment can be late. For one that we hear of later still, `attributeOrder` goes by when it was
-- paid, and it is nobody's sale.

GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint

-- As in 0270, and not while somebody is on a payment page with the code.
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
  -- A page lasts half an hour, and after that we ask Stripe ourselves (unpaidPages in payments.ts).
  IF EXISTS (SELECT 1 FROM orders WHERE creator_code_id = p_code AND status = 'created'
             AND stripe_checkout_session_id IS NOT NULL) THEN
    RAISE EXCEPTION 'somebody is on a payment page with this code: try again in an hour'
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
SET LOCAL ROLE sp_migrator;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM sp_definer;
