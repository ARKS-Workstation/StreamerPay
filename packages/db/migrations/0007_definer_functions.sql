-- The only paths for changes the application may not make itself (plan 4.2, T48, P13, P33). Each is
-- a SECURITY DEFINER function owned by sp_definer, with a pinned search_path, that checks its rule,
-- makes the change and writes audit_log in the same transaction. sp_definer holds only the
-- privileges these functions need (0008 takes back its CREATE on the schema). The acting founder
-- comes from the console's signed-in session and must be on the founders list.

-- Functions created before 0006 fixed the default privileges were callable by PUBLIC. Every role
-- that needs one has its own grant.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
--> statement-breakpoint

-- T48 referral_correction_days, kept equal to @sp/config by a test.
CREATE FUNCTION referral_correction_days() RETURNS integer
LANGUAGE sql IMMUTABLE
AS $$ SELECT 30 $$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION referral_correction_days() TO sp_app, sp_definer;
--> statement-breakpoint

-- Who may act as a founder. Not in plan 4.1; added so a void's confirming founder and the audit
-- actor are checked, not just any user (docs/PROGRESS.md, deviations). Only the owners add rows,
-- through a privileged path (the console invite, M0.24); the application can only read it.
CREATE TABLE founders (
  user_id uuid PRIMARY KEY REFERENCES users (id),
  added_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
REVOKE INSERT, UPDATE, DELETE ON founders FROM sp_app;
--> statement-breakpoint
GRANT SELECT ON users, founders, creators, creator_codes, orders, referrals, referral_voids, ledger_entries
  TO sp_definer;
--> statement-breakpoint
GRANT INSERT ON referrals, referral_voids, audit_log TO sp_definer;
--> statement-breakpoint
GRANT UPDATE (referrer_creator_id, corrected_at, correction_reason) ON referrals TO sp_definer;
--> statement-breakpoint
GRANT UPDATE (creator_id, is_primary) ON creator_codes TO sp_definer;
--> statement-breakpoint

-- An order paid through a code takes the code's lock, then the lock of the code owner's referral, so
-- reassign_code() and correct_referral() never miss a payment committing at the same time (they
-- count a paid order still awaiting attribution as a sale).
CREATE FUNCTION orders_paid_locks() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  owner uuid;
BEGIN
  IF NEW.paid_at IS NULL OR NEW.creator_code_id IS NULL
     OR (TG_OP = 'UPDATE' AND OLD.paid_at IS NOT NULL) THEN
    RETURN NEW;
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'mark an order paid under READ COMMITTED' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('code:' || NEW.creator_code_id::text, 0));
  SELECT creator_id INTO owner FROM creator_codes WHERE id = NEW.creator_code_id;
  PERFORM pg_advisory_xact_lock(hashtextextended('referral:' || owner::text, 0));
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER orders_paid_locks BEFORE INSERT OR UPDATE OF paid_at ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_paid_locks();
--> statement-breakpoint

-- The definer functions' audit actions are written only by them.
CREATE FUNCTION audit_log_definer_actions() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.action IN ('referral.correct', 'referral.void', 'code.reassign') AND current_user <> 'sp_definer'
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'only the definer functions write % entries', NEW.action USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER audit_log_definer_actions BEFORE INSERT ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_definer_actions();
--> statement-breakpoint

-- Setting an order's attribution to credited takes its code's lock, shared with reassign_code(), so
-- a code is never reassigned while a credited order through it commits.
CREATE OR REPLACE FUNCTION orders_attribution_fixed() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.attribution IS NOT DISTINCT FROM OLD.attribution THEN
    RETURN NEW;
  END IF;
  -- Serialized with the order's postings, so a sale committed meanwhile is seen.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'change an order''s attribution under READ COMMITTED' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.attribution = 'credited' AND NEW.creator_code_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('code:' || NEW.creator_code_id::text, 0));
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('ledger-order:' || NEW.id::text, 0));
  -- A sale this transaction posted is checked against the final attribution at COMMIT instead.
  IF EXISTS (SELECT 1 FROM ledger_entry_groups WHERE order_id = NEW.id AND kind = 'sale'
             AND created_xact <> ledger_current_xact())
     AND NOT (OLD.attribution IS NOT DISTINCT FROM 'credited'
              AND NEW.attribution IS NOT DISTINCT FROM 'self_purchase') THEN
    RAISE EXCEPTION 'order %''s attribution is fixed once its sale is posted; only a later self-purchase match changes it',
      NEW.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

SET LOCAL ROLE sp_definer;
--> statement-breakpoint

-- Shared checks: READ COMMITTED (each statement after a lock sees what others committed), a reason,
-- and a signed-in founder who is a real user.
CREATE FUNCTION definer_preconditions(p_reason text, p_founder uuid) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'run this under READ COMMITTED' USING ERRCODE = 'check_violation';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'a reason is required' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM founders f JOIN users u ON u.id = f.user_id
                 WHERE f.user_id = p_founder AND u.deleted_at IS NULL) THEN
    RAISE EXCEPTION '% is not a founder', p_founder USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;
--> statement-breakpoint

-- T48: an admin may correct a referral (or add a missing one) only within referral_correction_days
-- of the recruit's sign-up and before the recruit's first credited sale. A voided referral is final.
CREATE FUNCTION correct_referral(p_referred uuid, p_new_referrer uuid, p_reason text, p_founder uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  previous referrals%ROWTYPE;
  signed_up timestamptz;
  corrected timestamptz := clock_timestamp();
BEGIN
  PERFORM definer_preconditions(p_reason, p_founder);
  -- Shared with the ledger's referral check, so a sale posting and a correction never miss each other.
  PERFORM pg_advisory_xact_lock(hashtextextended('referral:' || p_referred::text, 0));

  SELECT created_at INTO signed_up FROM creators WHERE id = p_referred;
  IF signed_up IS NULL THEN
    RAISE EXCEPTION 'no streamer %', p_referred USING ERRCODE = 'check_violation';
  END IF;
  IF corrected > signed_up + make_interval(days => referral_correction_days()) THEN
    RAISE EXCEPTION 'a referral can be corrected only within % days of sign-up (T48)', referral_correction_days()
      USING ERRCODE = 'check_violation';
  END IF;
  -- A paid order still awaiting attribution counts: it is credited unless found otherwise.
  IF EXISTS (SELECT 1 FROM orders o JOIN creator_codes c ON c.id = o.creator_code_id
             WHERE c.creator_id = p_referred
               AND (o.attribution = 'credited' OR (o.attribution IS NULL AND o.paid_at IS NOT NULL)))
     OR EXISTS (SELECT 1 FROM ledger_entries WHERE account_type = 'creator' AND account_id = p_referred
                AND line = 'commission') THEN
    RAISE EXCEPTION 'a referral cannot be corrected after the streamer''s first credited sale (T48)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM referral_voids WHERE referred_creator_id = p_referred) THEN
    RAISE EXCEPTION 'a voided referral is final (P33)' USING ERRCODE = 'check_violation';
  END IF;

  SELECT * INTO previous FROM referrals WHERE referred_creator_id = p_referred FOR UPDATE;
  IF FOUND THEN
    IF previous.referrer_creator_id = p_new_referrer THEN
      RAISE EXCEPTION 'that is already the referrer' USING ERRCODE = 'check_violation';
    END IF;
    UPDATE referrals
    SET referrer_creator_id = p_new_referrer, corrected_at = corrected, correction_reason = p_reason
    WHERE referred_creator_id = p_referred;
  ELSE
    INSERT INTO referrals (referred_creator_id, referrer_creator_id, captured_via, corrected_at, correction_reason)
    VALUES (p_referred, p_new_referrer, 'correction', corrected, p_reason);
  END IF;

  INSERT INTO audit_log (actor, action, entity, before, after, reason)
  VALUES (
    'founder:' || p_founder, 'referral.correct', 'referral:' || p_referred,
    CASE WHEN previous.referred_creator_id IS NULL THEN NULL
         ELSE jsonb_build_object('referrer_creator_id', previous.referrer_creator_id) END,
    jsonb_build_object('referrer_creator_id', p_new_referrer),
    p_reason
  );
END
$$;
--> statement-breakpoint

-- P33: a founder confirms a self-referral. From then on the recruit's sales pay the platform (the
-- ledger checks this); moving the referral lines already held is the identity-check job's posting.
CREATE FUNCTION record_referral_void(p_referred uuid, p_reason text, p_founder uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  referrer uuid;
BEGIN
  PERFORM definer_preconditions(p_reason, p_founder);
  PERFORM pg_advisory_xact_lock(hashtextextended('referral:' || p_referred::text, 0));
  SELECT referrer_creator_id INTO referrer FROM referrals WHERE referred_creator_id = p_referred;
  IF referrer IS NULL THEN
    RAISE EXCEPTION 'streamer % has no referral to void', p_referred USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM referral_voids WHERE referred_creator_id = p_referred) THEN
    RAISE EXCEPTION 'the referral is already voided' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO referral_voids (referred_creator_id, reason, confirmed_by) VALUES (p_referred, p_reason, p_founder);
  INSERT INTO audit_log (actor, action, entity, before, after, reason)
  VALUES ('founder:' || p_founder, 'referral.void', 'referral:' || p_referred, NULL,
          jsonb_build_object('referrer_creator_id', referrer, 'voided', true), p_reason);
END
$$;
--> statement-breakpoint

-- P13: an admin may hand a code to another creator (an impersonated well-known channel) only before
-- the code has any credited sale.
CREATE FUNCTION reassign_code(p_code uuid, p_new_creator uuid, p_reason text, p_founder uuid)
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
REVOKE ALL ON FUNCTION definer_preconditions(text, uuid), correct_referral(uuid, uuid, text, uuid),
  record_referral_void(uuid, text, uuid), reassign_code(uuid, uuid, text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION correct_referral(uuid, uuid, text, uuid) TO sp_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION record_referral_void(uuid, text, uuid) TO sp_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION reassign_code(uuid, uuid, text, uuid) TO sp_app;
--> statement-breakpoint
SET LOCAL ROLE sp_migrator;
