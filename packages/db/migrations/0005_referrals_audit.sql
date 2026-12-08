-- Referrals, referral voids and the audit log (plan 4.1, 4.2, 12, T48, P33).
-- A referral is written once, when the recruit's account is created, and is then locked: the
-- application may add and read referrals but never change or remove one. The only change is an
-- admin correction through a SECURITY DEFINER function (M0.14), within referral_correction_days and
-- before the recruit's first credited sale, logged in audit_log. A void is permanent and written
-- only by a definer function that records the confirming founder.

CREATE TABLE referrals (
  -- One referrer ever (T48).
  referred_creator_id uuid PRIMARY KEY REFERENCES creators (id),
  referrer_creator_id uuid NOT NULL REFERENCES creators (id),
  -- invite_link: /join?ref=CODE at sign-up (P26); correction: added by an admin correction (T48).
  captured_via text NOT NULL CHECK (captured_via IN ('invite_link', 'correction')),
  locked_at timestamptz NOT NULL DEFAULT now(),
  corrected_at timestamptz,
  correction_reason text CHECK (correction_reason <> ''),
  CONSTRAINT referrals_not_self CHECK (referrer_creator_id <> referred_creator_id),
  CONSTRAINT referrals_correction_recorded CHECK ((corrected_at IS NULL) = (correction_reason IS NULL)),
  -- A referral added by a correction says when and why.
  CONSTRAINT referrals_correction_explained CHECK (captured_via <> 'correction' OR corrected_at IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX referrals_referrer ON referrals (referrer_creator_id);
--> statement-breakpoint

-- The referrer signed up before the recruit, which also makes a referral cycle impossible (4.2).
-- A referral from the invite link is written in the transaction that creates the recruit's
-- account: an already-registered streamer cannot be referred (12.1).
CREATE FUNCTION referrals_check() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  referrer_created timestamptz;
  referred_created timestamptz;
BEGIN
  -- Writes to one recruit's referral run one at a time with the ledger's referral check and the
  -- M0.14 correction and void functions, which take the same lock.
  PERFORM pg_advisory_xact_lock(hashtextextended('referral:' || NEW.referred_creator_id::text, 0));

  IF TG_OP = 'INSERT' THEN
    -- Locked when written; the application cannot choose the time or claim a correction.
    NEW.locked_at := now();
    IF NEW.captured_via = 'invite_link' AND (NEW.corrected_at IS NOT NULL OR NEW.correction_reason IS NOT NULL) THEN
      RAISE EXCEPTION 'an invite-link referral is not a correction' USING ERRCODE = 'check_violation';
    END IF;
    -- Any other referral comes only from correct_referral() (M0.14), which checks T48's window and
    -- first-sale rule and writes the audit log.
    IF NEW.captured_via <> 'invite_link' AND current_user <> 'sp_definer'
       AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      RAISE EXCEPTION 'only correct_referral() adds a referral after sign-up' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND (NEW.referred_creator_id <> OLD.referred_creator_id
      OR NEW.captured_via <> OLD.captured_via OR NEW.locked_at <> OLD.locked_at) THEN
    RAISE EXCEPTION 'a referral keeps its recruit, capture and lock time; only a correction changes the referrer'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.referrer_creator_id <> OLD.referrer_creator_id
     AND (NEW.corrected_at IS NULL OR NEW.corrected_at IS NOT DISTINCT FROM OLD.corrected_at) THEN
    RAISE EXCEPTION 'a new referrer is a correction, recorded with its time and reason'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.referrer_creator_id = NEW.referred_creator_id THEN
    RAISE EXCEPTION 'a streamer cannot refer themself' USING ERRCODE = 'check_violation';
  END IF;

  SELECT created_at INTO referrer_created FROM creators WHERE id = NEW.referrer_creator_id;
  SELECT created_at INTO referred_created FROM creators WHERE id = NEW.referred_creator_id;
  IF referrer_created >= referred_created THEN
    RAISE EXCEPTION 'a referrer signs up before the streamer they refer' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.captured_via = 'invite_link' AND referred_created <> transaction_timestamp() THEN
    RAISE EXCEPTION 'an invite-link referral is written when the recruit''s account is created'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER referrals_check BEFORE INSERT OR UPDATE ON referrals
  FOR EACH ROW EXECUTE FUNCTION referrals_check();
--> statement-breakpoint
-- A creator's sign-up time decides who may refer whom, so it is the database's and never changes
-- for the application: set on insert, and left out of sp_app's UPDATE grant.
CREATE FUNCTION creators_signed_up_now() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER creators_signed_up_now BEFORE INSERT ON creators
  FOR EACH ROW EXECUTE FUNCTION creators_signed_up_now();
--> statement-breakpoint
REVOKE UPDATE ON creators FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (handle, tier, status, invite_unlocked_at, activated_at, paused_until, first_payout_at)
  ON creators TO sp_app;
--> statement-breakpoint
-- A referral is never removed, by anyone.
CREATE TRIGGER referrals_no_delete BEFORE DELETE ON referrals
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
CREATE TRIGGER referrals_no_truncate BEFORE TRUNCATE ON referrals
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
REVOKE UPDATE, DELETE ON referrals FROM sp_app;
--> statement-breakpoint

-- A confirmed self-referral (P33). From then on the recruit's sales pay the 5% to the platform.
CREATE TABLE referral_voids (
  referred_creator_id uuid PRIMARY KEY REFERENCES referrals (referred_creator_id),
  reason text NOT NULL CHECK (reason <> ''),
  -- The founder who confirmed it.
  confirmed_by uuid NOT NULL REFERENCES users (id),
  at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TRIGGER referral_voids_append_only BEFORE UPDATE OR DELETE ON referral_voids
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
CREATE TRIGGER referral_voids_no_truncate BEFORE TRUNCATE ON referral_voids
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
-- Written only by record_referral_void() (M0.14), which runs as sp_definer.
REVOKE INSERT, UPDATE, DELETE ON referral_voids FROM sp_app;
--> statement-breakpoint

CREATE TABLE audit_log (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  -- 'system:<job>' or 'founder:<user id>', as in hold_events.
  actor text NOT NULL CHECK (actor ~ '^(system|founder):.+$'),
  action text NOT NULL CHECK (action ~ '^[a-z][a-z_.]*$'),
  -- '<table or kind>:<id>', for example 'referral:<referred creator id>'.
  entity text NOT NULL CHECK (entity ~ '^[a-z_]+:.+$'),
  before jsonb,
  after jsonb,
  reason text CHECK (reason <> ''),
  at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX audit_log_entity ON audit_log (entity, at);
--> statement-breakpoint
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
REVOKE UPDATE, DELETE ON audit_log FROM sp_app;
--> statement-breakpoint

-- Referral lines follow the referrals table (plan 5.2 step 8, 5.7, 12.3), checked at COMMIT with the
-- group's other checks:
-- - a credited sale pays the referral share to the streamer's referrer, and only while the
--   referral is not voided;
-- - a failed refund or won dispute that hands a voided referral's reversed share back to the
--   referrer moves it to the platform in the same transaction (a void group). A share the company
--   absorbed because it was already paid stays paid (T23).
-- The lock is shared with record_referral_void() and correct_referral() (M0.14), so a posting and a
-- void or correction of the same referral never both miss the other.
CREATE FUNCTION ledger_check_referrals(p_group uuid) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  g record;
  recruit uuid;
  paid_referrer uuid;
  active_referrer uuid;
BEGIN
  SELECT kind, order_id INTO g FROM ledger_entry_groups WHERE id = p_group;
  IF g.kind NOT IN ('sale', 'refund_failed', 'dispute_reinstated') THEN
    RETURN;
  END IF;
  SELECT e.account_id INTO recruit
  FROM ledger_entries e JOIN ledger_entry_groups sg ON sg.id = e.entry_group_id
  WHERE sg.order_id = g.order_id AND sg.kind = 'sale' AND e.line = 'commission';
  IF recruit IS NULL THEN
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('referral:' || recruit::text, 0));

  IF g.kind = 'sale' THEN
    SELECT account_id INTO paid_referrer FROM ledger_entries WHERE entry_group_id = p_group AND line = 'referral';
    SELECT r.referrer_creator_id INTO active_referrer FROM referrals r
    WHERE r.referred_creator_id = recruit
      AND NOT EXISTS (SELECT 1 FROM referral_voids v WHERE v.referred_creator_id = r.referred_creator_id);
    IF paid_referrer IS DISTINCT FROM active_referrer THEN
      RAISE EXCEPTION 'a credited sale pays the referral share to the streamer''s referrer, only while the referral is not voided'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM referral_voids WHERE referred_creator_id = recruit) AND EXISTS (
    SELECT 1
    FROM ledger_entries r
    JOIN ledger_entry_groups rg ON rg.id = r.entry_group_id
    WHERE rg.order_id = g.order_id AND rg.kind = 'sale' AND r.line = 'referral'
      AND ledger_line_remaining(r.id) <> 0
      AND EXISTS (SELECT 1 FROM ledger_entries rr WHERE rr.reverses_entry_id = r.id
                  AND rr.line = 'referral_reversal' AND rr.amount_cents <> 0
                  AND EXISTS (SELECT 1 FROM ledger_entries z
                              WHERE z.entry_group_id = p_group AND z.reverses_entry_id = rr.id))
  ) THEN
    RAISE EXCEPTION 'the referral is voided: move the returned referral share to the platform in the same transaction'
      USING ERRCODE = 'check_violation';
  END IF;
END
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ledger_check_referrals(uuid) TO sp_app, sp_definer;
--> statement-breakpoint
CREATE FUNCTION ledger_referrals_followed() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_TABLE_NAME = 'ledger_entry_groups' THEN
    PERFORM ledger_check_referrals(NEW.id);
  ELSE
    PERFORM ledger_check_referrals(NEW.entry_group_id);
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER ledger_entry_groups_referrals
  AFTER INSERT ON ledger_entry_groups
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.kind IN ('sale', 'refund_failed', 'dispute_reinstated'))
  EXECUTE FUNCTION ledger_referrals_followed();
--> statement-breakpoint
-- Lines queue the check too, so running the checks early (SET CONSTRAINTS ... IMMEDIATE) before the
-- lines exist cannot skip it.
CREATE CONSTRAINT TRIGGER ledger_entries_referrals
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.line IN ('commission', 'referral', 'referral_reversal'))
  EXECUTE FUNCTION ledger_referrals_followed();
