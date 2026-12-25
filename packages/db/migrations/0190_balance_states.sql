-- M2.20, M2b.5: what the balance states and the payout rules read besides the ledger (plan 5.6, 7.1,
-- 12.3).

-- Why money can be held (Creator Terms 27.2). The dashboard shows the reason, so each has words
-- there, and a new one is added here and in HOLD_REASONS.
ALTER TABLE hold_events DROP CONSTRAINT hold_events_reason_check;
--> statement-breakpoint
ALTER TABLE hold_events ADD CONSTRAINT hold_events_reason_check CHECK (reason IN (
  'radar_elevated', 'partial_refund', 'partial_dispute', 'fraud_review',
  'dispute_rate', 'bank_change', 'sanctions_match', 'tax_information', 'suspension',
  'first_payout_buyers'
));
--> statement-breakpoint
-- What a hold covers: one line; an order; one streamer's lines of an order; or a streamer's payouts.
ALTER TABLE hold_events ADD CONSTRAINT hold_events_subject CHECK (
  ledger_entry_id IS NULL OR num_nonnulls(order_id, creator_id) = 0
);
--> statement-breakpoint
ALTER TABLE hold_events ADD CONSTRAINT hold_events_reason_subject CHECK (
  CASE
    WHEN reason IN ('radar_elevated', 'partial_refund', 'partial_dispute') THEN order_id IS NOT NULL
    WHEN reason = 'fraud_review' THEN true
    -- These hold a streamer's payouts as a whole.
    ELSE creator_id IS NOT NULL AND order_id IS NULL
  END
);
--> statement-breakpoint
-- The first payout waits for 3 different buyers by rule, not by a hold. A founder who checked the
-- sales by hand lets it go (Creator Terms 14.7, 30.5): the one reason that is only ever released.
ALTER TABLE hold_events ADD CONSTRAINT hold_events_buyers_by_hand CHECK (
  reason <> 'first_payout_buyers' OR (action = 'release' AND actor LIKE 'founder:%')
);
--> statement-breakpoint

-- Whether a recruit and the streamer who invited them are two people (plan 12.3, P33; Creator Terms
-- 36.19-36.24). The newest row of a pair counts, and without one the referral share stays held, so a
-- check that never ran cannot pay one.
CREATE TABLE referral_checks (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  referred_creator_id uuid NOT NULL REFERENCES referrals (referred_creator_id),
  -- Who the referrer was then: a correction within 30 days (T48) makes another pair.
  referrer_creator_id uuid NOT NULL REFERENCES creators (id),
  result text NOT NULL CHECK (result IN ('passed', 'soft', 'hard')),
  -- What both accounts have in common, never the value itself.
  matches text[] NOT NULL DEFAULT '{}',
  -- 'system:<job>' or 'founder:<user id>', as in hold_events.
  actor text NOT NULL CHECK (actor ~ '^(system|founder):.+$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (referrer_creator_id <> referred_creator_id),
  CONSTRAINT referral_checks_matches CHECK (
    array_position(matches, NULL) IS NULL
    AND matches <@ ARRAY['bank_account', 'card', 'payout_name', 'device', 'ip']
  ),
  -- A match on the bank account or a card is hard, any other is soft. Only a founder passes a match.
  CONSTRAINT referral_checks_result CHECK (
    CASE result
      WHEN 'passed' THEN matches = '{}' OR actor LIKE 'founder:%'
      WHEN 'hard' THEN matches && ARRAY['bank_account', 'card']
      ELSE matches <> '{}' AND NOT matches && ARRAY['bank_account', 'card']
    END
  )
);
--> statement-breakpoint
CREATE INDEX referral_checks_pair
  ON referral_checks (referrer_creator_id, referred_creator_id, created_at DESC, id DESC);
--> statement-breakpoint
CREATE TRIGGER referral_checks_append_only BEFORE UPDATE OR DELETE ON referral_checks
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
CREATE TRIGGER referral_checks_no_truncate BEFORE TRUNCATE ON referral_checks
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
REVOKE UPDATE, DELETE ON referral_checks FROM sp_app;
--> statement-breakpoint

-- The first payout is made once its transfer is confirmed, and from then on T26 applies instead of
-- T25. Kept here so that whoever marks a payout paid cannot forget it.
CREATE FUNCTION payouts_first_paid() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE creators SET first_payout_at = NEW.paid_at
  WHERE id = NEW.creator_id AND first_payout_at IS NULL;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER payouts_first_paid AFTER UPDATE OF status ON payouts
  FOR EACH ROW WHEN (NEW.status = 'paid' AND OLD.status <> 'paid')
  EXECUTE FUNCTION payouts_first_paid();
