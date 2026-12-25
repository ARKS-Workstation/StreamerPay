-- Deleting an account, or only its streamer's side, and coming back to it (M1b.44; plan 9.4, 10.6;
-- Creator Terms section 30, Privacy Policy section 23). What of a person stays, and why: docs/db.md.

ALTER TABLE creator_closures
  -- `asked`: its owner closed it, in Settings.
  DROP CONSTRAINT creator_closures_cause_check,
  ADD CONSTRAINT creator_closures_cause_check CHECK (cause IN ('unfinished', 'asked')),
  -- It was suspended when it was closed, and is again when its owner comes back.
  ADD COLUMN suspended boolean NOT NULL DEFAULT false,
  -- When its owner came back to it (Creator Terms 30.7), and the account (`users`) that it had been
  -- on while it was closed: that one has the terms they had agreed to until then.
  ADD COLUMN reopened_at timestamptz,
  ADD COLUMN closed_user_id uuid REFERENCES users (id),
  ADD CONSTRAINT creator_closures_reopened CHECK (
    (reopened_at IS NULL) = (closed_user_id IS NULL) AND reopened_at >= closed_at
    AND (reopened_at IS NULL OR cause = 'asked')
  );
--> statement-breakpoint
-- An account is closed once at a time, and can be closed again after its owner came back.
DROP INDEX creator_closures_creator;
--> statement-breakpoint
CREATE UNIQUE INDEX creator_closures_creator ON creator_closures (creator_id)
  WHERE reopened_at IS NULL;
--> statement-breakpoint
CREATE INDEX creator_closures_past ON creator_closures (creator_id, reopened_at)
  WHERE reopened_at IS NOT NULL;
--> statement-breakpoint
DROP INDEX creator_closures_counts;
--> statement-breakpoint
CREATE INDEX creator_closures_counts ON creator_closures (closed_at)
  WHERE counts_deleted_at IS NULL AND reopened_at IS NULL;
--> statement-breakpoint

-- Whether something about an order is not settled yet: it is being paid, its money is not in the
-- ledger, it is disputed, or a refund of it is under way.
CREATE FUNCTION order_is_open(p_order uuid) RETURNS boolean
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM orders o WHERE o.id = p_order AND (
      o.status IN ('created', 'disputed')
      OR (o.status = 'paid' AND NOT EXISTS (
        SELECT 1 FROM ledger_entry_groups g WHERE g.order_id = o.id AND g.kind = 'sale'
      ))
      OR EXISTS (
        SELECT 1 FROM refunds r WHERE r.order_id = o.id AND r.status IN ('requested', 'pending')
      )
    )
  )
$$;
--> statement-breakpoint

-- Whether a streamer had agreed to the Creator Terms by a time, with the account they were on then:
-- whoever closed theirs and came back starts over, and agrees again (Creator Terms 1.7, 30.7).
CREATE FUNCTION creator_had_agreed(p_creator uuid, p_at timestamptz) RETURNS boolean
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM terms_acceptances t
    WHERE t.document = 'creator' AND t.accepted_at <= p_at AND t.user_id = coalesce(
      (SELECT x.closed_user_id FROM creator_closures x
       WHERE x.creator_id = p_creator AND x.reopened_at > p_at
       ORDER BY x.reopened_at LIMIT 1),
      (SELECT c.user_id FROM creators c WHERE c.id = p_creator)
    )
  )
$$;
--> statement-breakpoint

-- Who gets the 5% of a streamer's sale whose checkout started at `p_started_at` (plan 5.2 step 8,
-- 12.3): whoever invited them, once both had agreed to the Creator Terms (1.7, 36.6), unless a founder
-- voided the referral, or the inviter's account was closed at that time (30.3 (c), 36.30). Null: the
-- platform keeps it. A suspended inviter gets it, on hold (36.30).
--
-- This is the one rule of when a referral counts: an order's snapshot, its posting, the ledger's own
-- check below and the inviter's page (`referralCounts` in @sp/db, which asks about 'infinity', that
-- is, now) all go by it. For one time it always says the same, but for a void or a correction since.
CREATE FUNCTION sale_referrer(p_streamer uuid, p_started_at timestamptz) RETURNS uuid
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT r.referrer_creator_id FROM referrals r
  WHERE r.referred_creator_id = p_streamer
    AND NOT EXISTS (
      SELECT 1 FROM referral_voids v WHERE v.referred_creator_id = r.referred_creator_id
    )
    AND creator_had_agreed(r.referred_creator_id, p_started_at)
    AND creator_had_agreed(r.referrer_creator_id, p_started_at)
    AND NOT EXISTS (
      SELECT 1 FROM creator_closures x
      WHERE x.creator_id = r.referrer_creator_id AND x.closed_at <= p_started_at
        AND (x.reopened_at IS NULL OR x.reopened_at > p_started_at)
    )
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION order_is_open(uuid), creator_had_agreed(uuid, timestamptz),
  sale_referrer(uuid, timestamptz) TO sp_app;
--> statement-breakpoint

-- As in 0023, but a sale's referral share goes to whom `sale_referrer` names.
CREATE OR REPLACE FUNCTION ledger_check_referrals(p_group uuid) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  g record;
  recruit uuid;
  paid_referrer uuid;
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
    IF paid_referrer IS DISTINCT FROM (
      SELECT sale_referrer(recruit, o.created_at) FROM orders o WHERE o.id = g.order_id
    ) THEN
      RAISE EXCEPTION 'a credited sale pays the referral share to the streamer''s referrer, and only while the referral counts (sale_referrer)'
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

-- What the functions below need, and no more.
GRANT EXECUTE ON FUNCTION order_is_open(uuid) TO sp_definer;
--> statement-breakpoint
GRANT SELECT ON entitlements, devices, refresh_tokens, device_codes, licence_tokens, play_sessions,
  game_events, downloads, crash_reports, support_threads, refunds, ledger_entry_groups,
  terms_acceptances, page_takedowns, badge_settings, sale_events TO sp_definer;
--> statement-breakpoint
GRANT DELETE ON devices, refresh_tokens, device_codes, licence_tokens, play_sessions, game_events,
  downloads, crash_reports, support_threads, page_takedowns, badge_settings, sale_events TO sp_definer;
--> statement-breakpoint
GRANT INSERT (email, email_normalized) ON users TO sp_definer;
--> statement-breakpoint
GRANT UPDATE (user_id) ON terms_acceptances TO sp_definer;
--> statement-breakpoint
GRANT UPDATE (status) ON creators TO sp_definer;
--> statement-breakpoint
GRANT UPDATE (reopened_at, closed_user_id) ON creator_closures TO sp_definer;
--> statement-breakpoint

-- As sp_definer from here, as in 0101.
GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint
DROP FUNCTION forget_closed_creator(uuid);
--> statement-breakpoint
DROP FUNCTION release_closed_creator(uuid);
--> statement-breakpoint

-- What a closed account leaves in tables from which the application deletes nothing: the emails to
-- it, with our answers among them; what its owner wrote to us, before they had an account too; their
-- record from the form; where the dashboard was opened from; and what a founder took off the page, how
-- the badge was set and which sales it could show. What we told them about their account stays
-- (policy 7.8), without the email that carried it.
--
-- At the closing `p_before` is null and all of it goes, except what a founder still has to answer.
-- The rest goes later: an email that came after the closing, once it was sent or given up before
-- `p_before`, and what nobody answered, once the account was closed before it.
--
-- Whoever never agreed to the terms was no streamer of ours yet. They are a lead again, if they came
-- from the form, and what they wrote is a lead's or a stranger's, for as long as we keep that.
CREATE FUNCTION forget_closed_creator(p_creator uuid, p_before timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  person uuid;
  closure record;
  lead uuid;
  emails uuid[];
BEGIN
  SELECT user_id INTO person FROM creators WHERE id = p_creator AND status = 'closed';
  IF person IS NULL THEN
    RAISE EXCEPTION 'account % is not closed', p_creator USING ERRCODE = 'check_violation';
  END IF;
  SELECT closed_at, cause INTO STRICT closure FROM creator_closures
  WHERE creator_id = p_creator AND reopened_at IS NULL;
  SELECT id INTO lead FROM leads WHERE creator_id = p_creator;
  IF closure.cause = 'unfinished' THEN
    UPDATE inbound_replies SET creator_id = NULL, lead_id = lead WHERE creator_id = p_creator;
    lead := NULL;
  ELSIF p_before IS NULL THEN
    UPDATE inbound_replies SET creator_id = p_creator, lead_id = NULL
    WHERE lead_id = lead
       OR (lead_id IS NULL AND creator_id IS NULL
           AND sender = (SELECT email FROM users WHERE id = person));
  END IF;

  SELECT array_agg(id) INTO emails FROM messages
  WHERE (creator_id = p_creator OR lead_id = lead)
    AND (p_before IS NULL OR coalesce(sent_at, cancelled_at) < p_before);
  DELETE FROM reply_answers WHERE message_id = ANY (emails);
  DELETE FROM messages WHERE id = ANY (emails);
  DELETE FROM inbound_replies r
  WHERE r.creator_id = p_creator
    AND (r.settled_at IS NOT NULL OR closure.closed_at < p_before)
    AND NOT EXISTS (SELECT 1 FROM reply_answers a WHERE a.reply_id = r.id);
  DELETE FROM leads WHERE id = lead;
  DELETE FROM account_sightings WHERE user_id = person;
  DELETE FROM page_takedowns WHERE creator_id = p_creator;
  DELETE FROM badge_settings WHERE creator_id = p_creator;
  DELETE FROM sale_events WHERE creator_id = p_creator;
END
$$;
--> statement-breakpoint

-- Takes a closed streamer's account off the person it was of, who keeps their own: they have a game,
-- or are a founder. Its code and page name, and the Creator Terms they agreed to, belong from here
-- on to an account that is nobody's, which this returns. That one has their address too, until the
-- application finds that no money is on its way to them.
CREATE FUNCTION release_closed_creator(p_creator uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  person uuid;
  nobody uuid;
BEGIN
  SELECT user_id INTO person FROM creators WHERE id = p_creator AND status = 'closed';
  IF person IS NULL THEN
    RAISE EXCEPTION 'account % is not closed', p_creator USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO users (email, email_normalized, deleted_at)
  SELECT email, email_normalized, clock_timestamp() FROM users WHERE id = person
  RETURNING id INTO nobody;
  UPDATE creators SET user_id = nobody WHERE id = p_creator;
  UPDATE terms_acceptances SET user_id = nobody WHERE user_id = person AND document = 'creator';
  RETURN nobody;
END
$$;
--> statement-breakpoint

-- Gives a streamer's account back to its owner, who closed it themselves and has signed in to join
-- again (Creator Terms 30.7): with its code, its page name, its money and whom it invited, on the
-- account that is theirs now (`p_user`). They have agreed to nothing yet, so it does nothing until
-- they do (1.7). If it was suspended as they closed it, it still is. Says what it is now.
CREATE FUNCTION reopen_closed_creator(p_creator uuid, p_user uuid, p_at timestamptz) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  closure record;
  now_is text;
BEGIN
  SELECT x.id, x.closed_at, x.suspended, c.user_id INTO closure
  FROM creators c JOIN creator_closures x ON x.creator_id = c.id
  WHERE c.id = p_creator AND c.status = 'closed' AND x.reopened_at IS NULL AND x.cause = 'asked';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'account % was not closed by its owner', p_creator USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'account % is deleted', p_user USING ERRCODE = 'check_violation';
  END IF;
  now_is := CASE WHEN closure.suspended THEN 'suspended' ELSE 'active' END;
  UPDATE creators SET user_id = p_user, status = now_is WHERE id = p_creator;
  UPDATE creator_closures
  SET reopened_at = greatest(p_at, closure.closed_at), closed_user_id = closure.user_id
  WHERE id = closure.id;
  RETURN now_is;
END
$$;
--> statement-breakpoint

-- As in 0101, for accounts that are still closed. It passes over one whose owner is coming back.
CREATE OR REPLACE FUNCTION forget_closed_counts(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  due uuid[];
BEGIN
  PERFORM check_period_over('closedCounts', p_before);
  SELECT array_agg(creator_id) INTO due FROM (
    SELECT x.creator_id FROM creator_closures x JOIN creators c ON c.id = x.creator_id
    WHERE x.counts_deleted_at IS NULL AND x.reopened_at IS NULL AND x.closed_at < p_before
    ORDER BY x.closed_at, x.id LIMIT p_limit
    FOR NO KEY UPDATE OF x, c SKIP LOCKED
  ) held;
  DELETE FROM visit_totals WHERE code_id IN (SELECT id FROM creator_codes WHERE creator_id = ANY (due));
  DELETE FROM command_hits WHERE code_id IN (SELECT id FROM creator_codes WHERE creator_id = ANY (due));
  DELETE FROM funnel_events WHERE subject_id = ANY (due);
  UPDATE creators SET activated_at = NULL, invite_unlocked_at = NULL WHERE id = ANY (due);
  UPDATE creator_closures SET counts_deleted_at = clock_timestamp()
  WHERE creator_id = ANY (due) AND reopened_at IS NULL;
  RETURN coalesce(cardinality(due), 0);
END
$$;
--> statement-breakpoint

-- What the games of a deleted account left behind: its devices with their tokens, the licences they
-- were given, what was played, reached and downloaded, their crash reports, and what its owner asked
-- of support (policy 23.2). What belongs to an order that is still open stays until that is settled
-- (20.7, 23.1).
CREATE FUNCTION forget_player(p_user uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  copies uuid[];
  machines uuid[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user AND deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'account % is not deleted', p_user USING ERRCODE = 'check_violation';
  END IF;
  SELECT array_agg(id) INTO copies FROM entitlements
  WHERE user_id = p_user AND (order_id IS NULL OR NOT order_is_open(order_id));
  SELECT array_agg(id) INTO machines FROM devices WHERE entitlement_id = ANY (copies);
  DELETE FROM crash_reports r USING devices d
  WHERE d.id = ANY (machines) AND r.install_id = d.install_id AND r.game_id = d.game_id;
  DELETE FROM refresh_tokens WHERE device_id = ANY (machines);
  DELETE FROM device_codes WHERE entitlement_id = ANY (copies);
  DELETE FROM devices WHERE id = ANY (machines);
  DELETE FROM licence_tokens WHERE entitlement_id = ANY (copies);
  DELETE FROM play_sessions WHERE entitlement_id = ANY (copies);
  DELETE FROM game_events WHERE entitlement_id = ANY (copies);
  DELETE FROM downloads WHERE entitlement_id = ANY (copies);
  DELETE FROM support_threads
  WHERE buyer_user_id = p_user AND (order_id IS NULL OR NOT order_is_open(order_id));
END
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION
  forget_closed_creator(uuid, timestamptz),
  release_closed_creator(uuid),
  reopen_closed_creator(uuid, uuid, timestamptz),
  forget_player(uuid)
TO sp_app;
--> statement-breakpoint
SET LOCAL ROLE sp_migrator;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM sp_definer;
