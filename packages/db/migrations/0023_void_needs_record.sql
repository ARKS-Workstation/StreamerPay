-- M0 review: two rules for referral lines and voids (plan 12.3, P33, T23).
--
-- 1. A void group moves referral shares to the platform only after a founder has recorded the void
--    (record_referral_void(), with a reason and an audit entry). Before, any sp_app code could post
--    one and take a share from a referrer whose referral still stands.
-- 2. A failed refund or won dispute that puts a voided referral's share back no longer asks for a
--    void group when that share sits in an exported or paid payout: it is paid and stays paid, as
--    an absorbed share does (T23). Before, no posting was valid in that case, because a void cannot
--    reverse a paid share.
--
-- Same lock as record_referral_void() and correct_referral(), so a void group and the void record
-- of the same referral never both miss the other.
CREATE OR REPLACE FUNCTION ledger_check_referrals(p_group uuid) RETURNS void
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
  IF g.kind NOT IN ('sale', 'refund_failed', 'dispute_reinstated', 'void') THEN
    RETURN;
  END IF;
  SELECT e.account_id INTO recruit
  FROM ledger_entries e JOIN ledger_entry_groups sg ON sg.id = e.entry_group_id
  WHERE sg.order_id = g.order_id AND sg.kind = 'sale' AND e.line = 'commission';
  IF recruit IS NULL THEN
    IF g.kind = 'void' THEN
      RAISE EXCEPTION 'a void moves the referral shares of a credited sale' USING ERRCODE = 'check_violation';
    END IF;
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('referral:' || recruit::text, 0));

  IF g.kind = 'void' THEN
    IF NOT EXISTS (SELECT 1 FROM referral_voids WHERE referred_creator_id = recruit) THEN
      RAISE EXCEPTION 'a void follows a founder''s record of it (record_referral_void)'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF g.kind = 'sale' THEN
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
      -- A share in an exported or paid payout is paid and stays paid (T23).
      AND NOT EXISTS (SELECT 1 FROM payout_items i JOIN payouts p ON p.id = i.payout_id
                      WHERE i.ledger_entry_id = r.id AND i.released_at IS NULL
                        AND p.status IN ('exported', 'paid'))
  ) THEN
    RAISE EXCEPTION 'the referral is voided: move the returned referral share to the platform in the same transaction'
      USING ERRCODE = 'check_violation';
  END IF;
END
$$;
--> statement-breakpoint
DROP TRIGGER ledger_entry_groups_referrals ON ledger_entry_groups;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER ledger_entry_groups_referrals
  AFTER INSERT ON ledger_entry_groups
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.kind IN ('sale', 'refund_failed', 'dispute_reinstated', 'void'))
  EXECUTE FUNCTION ledger_referrals_followed();
--> statement-breakpoint
-- Lines queue the check too, so running the checks early (SET CONSTRAINTS ... IMMEDIATE) before the
-- lines exist cannot skip it.
DROP TRIGGER ledger_entries_referrals ON ledger_entries;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER ledger_entries_referrals
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.line IN ('commission', 'referral', 'referral_reversal', 'void_transfer'))
  EXECUTE FUNCTION ledger_referrals_followed();
