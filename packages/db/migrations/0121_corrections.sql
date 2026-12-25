-- M2.24: corrections by a founder of whose sale an order is (Creator Terms 8.4, 8.6, 28.4). A sale that we
-- had taken for the streamer's own purchase is credited after all; a commission from an order that was
-- made with a stolen card, by software or by somebody who was paid for it is taken back.
--
-- The ledger gets a kind of posting for it, `correction`: it takes back every line that stands of the
-- order and shares its N anew, by whose sale it is now. So it can follow whatever was posted before,
-- and another correction can follow it.

ALTER TABLE orders DROP CONSTRAINT orders_attribution_check;
--> statement-breakpoint
ALTER TABLE orders ADD CONSTRAINT orders_attribution_check
  CHECK (attribution IN ('credited', 'self_purchase', 'fraud', 'no_code', 'free_copy'));
--> statement-breakpoint
-- Why nobody earns on it: what the buyer has in common with the streamer (0112), or what a founder found.
ALTER TABLE orders DROP CONSTRAINT orders_attribution_reasons;
--> statement-breakpoint
ALTER TABLE orders ADD CONSTRAINT orders_attribution_reasons CHECK (
  CASE coalesce(attribution, '')
    WHEN 'self_purchase' THEN attribution_reasons IS NOT NULL AND cardinality(attribution_reasons) > 0
      AND attribution_reasons <@ ARRAY['account', 'card', 'device', 'ip', 'payout_name', 'founder']
    WHEN 'fraud' THEN attribution_reasons IS NOT NULL AND cardinality(attribution_reasons) = 1
      AND attribution_reasons <@ ARRAY['stolen_card', 'software', 'paid_buyer']
    ELSE attribution_reasons IS NULL
  END
);
--> statement-breakpoint

-- What founders decided about whose sale an order is: the newest one counts, and no check changes it.
CREATE TABLE order_corrections (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  order_id uuid NOT NULL REFERENCES orders (id),
  attribution text NOT NULL CHECK (attribution IN ('credited', 'self_purchase', 'fraud')),
  -- What the order was before.
  was text NOT NULL,
  was_reasons text[],
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  confirmed_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
--> statement-breakpoint
CREATE INDEX order_corrections_order ON order_corrections (order_id, created_at DESC);
--> statement-breakpoint
CREATE TRIGGER order_corrections_append_only BEFORE UPDATE OR DELETE ON order_corrections
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
CREATE TRIGGER order_corrections_no_truncate BEFORE TRUNCATE ON order_corrections
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
REVOKE ALL ON order_corrections FROM sp_app;
--> statement-breakpoint
GRANT SELECT ON order_corrections TO sp_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON order_corrections TO sp_definer;
--> statement-breakpoint

ALTER TABLE ledger_entry_groups DROP CONSTRAINT ledger_entry_groups_kind_check;
--> statement-breakpoint
ALTER TABLE ledger_entry_groups ADD CONSTRAINT ledger_entry_groups_kind_check CHECK (kind IN (
  'sale', 'boost', 'refund', 'refund_failed', 'dispute_withdrawn', 'dispute_reinstated', 'void', 'cost',
  'reattribution', 'correction'
));
--> statement-breakpoint

-- As in 0004, with the lines that a correction posted.
CREATE OR REPLACE FUNCTION ledger_order_originals(p_order uuid)
RETURNS TABLE (entry_id uuid, line text, remaining bigint)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT e.id, e.line, ledger_line_remaining(e.id)
  FROM ledger_entries e JOIN ledger_entry_groups g ON g.id = e.entry_group_id
  WHERE g.order_id = p_order AND g.kind IN ('sale', 'boost', 'void', 'reattribution', 'correction')
    AND e.reverses_entry_id IS NULL
$$;
--> statement-breakpoint

-- Whether something of an order's sale stands, and no commission with it.
CREATE FUNCTION ledger_earns_nobody(p_order uuid) RETURNS boolean
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(bool_or(x.remaining <> 0), false)
    AND NOT coalesce(bool_or(x.line = 'commission' AND x.remaining <> 0), false)
    -- 30% of a cent or two rounds to nothing, and is a commission all the same.
    AND NOT EXISTS (
      SELECT 1 FROM ledger_entries e JOIN ledger_entry_groups g ON g.id = e.entry_group_id
      WHERE g.order_id = p_order AND e.line = 'commission' AND e.amount_cents = 0
        AND NOT EXISTS (SELECT 1 FROM ledger_entries r WHERE r.reverses_entry_id = e.id)
    )
  FROM ledger_order_originals(p_order) x
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ledger_earns_nobody(uuid) TO sp_app;
--> statement-breakpoint

-- As in 0004, with corrections.
CREATE OR REPLACE FUNCTION ledger_check_group(p_group uuid) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  g record;
  o record;
  line_count integer;
  n_line_count integer;
  total bigint;
  expected bigint;
  bad text;
  answered_kind text;
  answered_groups integer;
  answered_group uuid;
  answered_total bigint;
  kinds_match boolean;
  boost_line record;
  share_kept bigint := 0;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'post to the ledger under READ COMMITTED' USING ERRCODE = 'check_violation';
  END IF;

  SELECT kind, order_id INTO g FROM ledger_entry_groups WHERE id = p_group;

  -- One order's postings are checked one transaction at a time; every statement below then sees
  -- what the others committed.
  IF g.order_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('ledger-order:' || g.order_id::text, 0));
  END IF;

  SELECT count(*), count(*) FILTER (WHERE NOT ledger_is_fee(line)),
         coalesce(sum(amount_cents) FILTER (WHERE NOT ledger_is_fee(line)), 0)
    INTO line_count, n_line_count, total
  FROM ledger_entries WHERE entry_group_id = p_group;

  IF line_count = 0 THEN
    RAISE EXCEPTION 'ledger group % has no lines', p_group USING ERRCODE = 'check_violation';
  END IF;

  IF EXISTS (SELECT 1 FROM ledger_entries WHERE entry_group_id = p_group
             AND order_id IS DISTINCT FROM g.order_id) THEN
    RAISE EXCEPTION 'every line of ledger group % belongs to the group''s order', p_group
      USING ERRCODE = 'check_violation';
  END IF;

  -- Which lines each kind of posting may hold.
  SELECT string_agg(DISTINCT line, ', ') INTO bad FROM ledger_entries e
  WHERE e.entry_group_id = p_group AND NOT CASE g.kind
    WHEN 'sale' THEN e.line IN ('commission', 'referral', 'platform_share', 'publisher_share')
      AND e.reverses_entry_id IS NULL AND e.amount_cents >= 0
    WHEN 'boost' THEN e.reverses_entry_id IS NULL
      AND ((e.line = 'boost' AND e.amount_cents >= 0) OR (e.line = 'publisher_share' AND e.amount_cents <= 0))
    WHEN 'void' THEN e.line = 'void_transfer' AND (
      (e.reverses_entry_id IS NOT NULL AND e.amount_cents <= 0)
      OR (e.reverses_entry_id IS NULL AND e.account_type = 'platform' AND e.amount_cents >= 0))
    WHEN 'reattribution' THEN
      (e.reverses_entry_id IS NOT NULL AND e.line IN ('reversal', 'referral_reversal', 'referrer_absorbed'))
      OR (e.reverses_entry_id IS NULL AND e.line IN ('platform_share', 'publisher_share') AND e.amount_cents >= 0)
    WHEN 'correction' THEN
      (e.reverses_entry_id IS NOT NULL AND e.line IN ('reversal', 'referral_reversal', 'referrer_absorbed'))
      OR (e.reverses_entry_id IS NULL AND e.amount_cents >= 0
          AND e.line IN ('commission', 'referral', 'boost', 'platform_share', 'publisher_share'))
    WHEN 'cost' THEN ledger_is_fee(e.line)
    -- refund, refund_failed, dispute_withdrawn, dispute_reinstated: reversals, plus company fees.
    ELSE (e.line IN ('reversal', 'referral_reversal', 'referrer_absorbed') AND e.reverses_entry_id IS NOT NULL)
      OR ledger_is_fee(e.line)
  END;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'a % group cannot hold these lines as posted: %', g.kind, bad
      USING ERRCODE = 'check_violation';
  END IF;

  IF g.kind = 'cost' THEN
    RETURN;
  END IF;

  SELECT od.n_cents, od.attribution, cc.creator_id AS code_creator_id, gm.publisher_id
    INTO o
  FROM orders od
  JOIN games gm ON gm.id = od.game_id
  LEFT JOIN creator_codes cc ON cc.id = od.creator_code_id
  WHERE od.id = g.order_id;
  IF o.n_cents IS NULL THEN
    RAISE EXCEPTION 'order % has no N yet, so nothing can be posted for it', g.order_id
      USING ERRCODE = 'check_violation';
  END IF;

  IF g.kind IN ('sale', 'correction') THEN
    -- A correction takes back all that stands of the order and shares its N anew, so its new lines are
    -- held to what a sale is held to.
    expected := CASE g.kind WHEN 'sale' THEN o.n_cents ELSE 0 END;
    IF o.n_cents <= 0 THEN
      RAISE EXCEPTION 'order % has N of % cents: post nothing and flag it (plan 5.2 step 5)', g.order_id, o.n_cents
        USING ERRCODE = 'check_violation';
    END IF;
    IF o.attribution IS NULL THEN
      RAISE EXCEPTION 'order % is attributed before its sale is posted', g.order_id
        USING ERRCODE = 'check_violation';
    END IF;
    -- A commission only on a credited order, to the creator whose code it carries (plan 5.2, 5.7).
    IF (SELECT count(*) FROM ledger_entries WHERE entry_group_id = p_group AND reverses_entry_id IS NULL AND line = 'commission')
       <> (CASE WHEN o.attribution = 'credited' THEN 1 ELSE 0 END) THEN
      RAISE EXCEPTION 'a % order has % commission line', o.attribution,
        CASE WHEN o.attribution = 'credited' THEN 'exactly one' ELSE 'no' END
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM ledger_entries WHERE entry_group_id = p_group AND reverses_entry_id IS NULL AND line = 'commission'
               AND account_id IS DISTINCT FROM o.code_creator_id) THEN
      RAISE EXCEPTION 'the commission goes to the creator whose code the order carries'
        USING ERRCODE = 'check_violation';
    END IF;
    IF (SELECT count(*) FROM ledger_entries WHERE entry_group_id = p_group AND reverses_entry_id IS NULL AND line = 'publisher_share'
        AND account_id = o.publisher_id) <> 1
       OR (SELECT count(*) FROM ledger_entries WHERE entry_group_id = p_group AND reverses_entry_id IS NULL AND line = 'publisher_share') <> 1
       OR (SELECT count(*) FROM ledger_entries WHERE entry_group_id = p_group AND reverses_entry_id IS NULL AND line = 'platform_share') <> 1
       OR (SELECT count(*) FROM ledger_entries WHERE entry_group_id = p_group AND reverses_entry_id IS NULL AND line = 'referral') > 1 THEN
      RAISE EXCEPTION 'a sale has one platform line, one line for the game''s publisher and at most one referral'
        USING ERRCODE = 'check_violation';
    END IF;
    -- The referrer's 5% is the platform's 5% (plan 5.2): a referred sale gives the platform nothing.
    IF EXISTS (SELECT 1 FROM ledger_entries WHERE entry_group_id = p_group AND reverses_entry_id IS NULL AND line = 'referral')
       AND EXISTS (SELECT 1 FROM ledger_entries WHERE entry_group_id = p_group AND reverses_entry_id IS NULL AND line = 'platform_share'
                   AND amount_cents <> 0) THEN
      RAISE EXCEPTION 'a referred sale gives the platform nothing' USING ERRCODE = 'check_violation';
    END IF;
    IF g.kind = 'correction' THEN
      IF (SELECT c.attribution FROM order_corrections c WHERE c.order_id = g.order_id
          ORDER BY c.created_at DESC, c.id DESC LIMIT 1) IS DISTINCT FROM o.attribution THEN
        RAISE EXCEPTION 'a correction follows a founder''s record of it (correct_attribution)'
          USING ERRCODE = 'check_violation';
      END IF;
      IF (o.attribution = 'credited') = EXISTS (
        SELECT 1 FROM ledger_entries e JOIN ledger_entries r ON r.id = e.reverses_entry_id
        WHERE e.entry_group_id = p_group AND r.line = 'commission'
      ) THEN
        RAISE EXCEPTION 'a correction changes whether the streamer earns on the order'
          USING ERRCODE = 'check_violation';
      END IF;
      -- An inviter who was paid their share and kept it has it already. Then the company, which bore it,
      -- gets it back instead (`share_kept`), and nobody is paid twice.
      SELECT coalesce(sum(e.amount_cents), 0) INTO share_kept
      FROM ledger_entries e JOIN ledger_entries r ON r.id = e.reverses_entry_id
      WHERE e.entry_group_id = p_group AND e.line = 'referrer_absorbed' AND r.line = 'referrer_absorbed';
      IF (SELECT coalesce(sum(amount_cents), 0) FROM ledger_entries
          WHERE entry_group_id = p_group AND reverses_entry_id IS NULL) + share_kept <> o.n_cents THEN
        RAISE EXCEPTION 'a correction shares all of the order''s N anew' USING ERRCODE = 'check_violation';
      END IF;
      IF share_kept <> 0 AND EXISTS (SELECT 1 FROM ledger_entries WHERE entry_group_id = p_group
                                     AND reverses_entry_id IS NULL AND amount_cents <> 0
                                     AND line IN ('referral', 'platform_share')) THEN
        RAISE EXCEPTION 'a referral share that was kept is not given a second time' USING ERRCODE = 'check_violation';
      END IF;
      IF EXISTS (
        SELECT 1 FROM ledger_entries e JOIN ledger_entries r ON r.id = e.reverses_entry_id
        WHERE e.entry_group_id = p_group
          AND ((r.reverses_entry_id IS NOT NULL AND r.line <> 'referrer_absorbed') OR r.entry_group_id = p_group)
      ) OR EXISTS (
        SELECT 1 FROM ledger_order_originals(g.order_id) x JOIN ledger_entries e ON e.id = x.entry_id
        WHERE e.entry_group_id <> p_group
          AND x.remaining <> CASE WHEN share_kept <> 0 AND EXISTS (
            SELECT 1 FROM ledger_entries a JOIN ledger_entries z ON z.reverses_entry_id = a.id
            WHERE a.reverses_entry_id = e.id AND z.entry_group_id = p_group
          ) THEN share_kept ELSE 0 END
      ) THEN
        RAISE EXCEPTION 'a correction takes back every line that stood of the order, and only those'
          USING ERRCODE = 'check_violation';
      END IF;
      -- The launch boost comes back with a sale that had it, as it was: its slot was never given away.
      IF (SELECT coalesce(array_agg(ROW (e.account_id, e.amount_cents)::text ORDER BY e.id), '{}')
          FROM ledger_entries e WHERE e.entry_group_id = p_group AND e.line = 'boost')
         <> (SELECT coalesce(array_agg(ROW (l.account_id, l.amount_cents)::text ORDER BY l.id), '{}')
             FROM creator_boosts b JOIN ledger_entries l ON l.entry_group_id = b.entry_group_id AND l.line = 'boost'
             WHERE b.order_id = g.order_id AND o.attribution IS NOT DISTINCT FROM 'credited') THEN
        RAISE EXCEPTION 'a correction gives the boost back that the order had, and no other'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;

  ELSIF g.kind = 'boost' THEN
    expected := 0;
    -- One top-up to the streamer credited on the order's standing sale, taken from that sale's
    -- publisher and no larger than its share, with the boost slot claimed (plan 5.3, T18, P3).
    IF (SELECT count(*) FROM ledger_entries WHERE entry_group_id = p_group AND line = 'boost') <> 1
       OR (SELECT count(*) FROM ledger_entries WHERE entry_group_id = p_group AND line = 'publisher_share') <> 1 THEN
      RAISE EXCEPTION 'a boost has one top-up line and one publisher line' USING ERRCODE = 'check_violation';
    END IF;
    SELECT account_id, amount_cents INTO boost_line FROM ledger_entries
    WHERE entry_group_id = p_group AND line = 'boost';
    IF o.attribution IS DISTINCT FROM 'credited' OR EXISTS (
      SELECT 1 FROM ledger_entries e WHERE e.entry_group_id = p_group AND NOT EXISTS (
        SELECT 1 FROM ledger_entries s JOIN ledger_entry_groups sg ON sg.id = s.entry_group_id
        WHERE sg.order_id = g.order_id AND sg.kind IN ('sale', 'correction')
          AND s.line = CASE e.line WHEN 'boost' THEN 'commission' ELSE 'publisher_share' END
          AND s.account_id = e.account_id
          AND ledger_line_remaining(s.id) = s.amount_cents
          AND (e.line = 'boost' OR -e.amount_cents <= s.amount_cents))
    ) THEN
      RAISE EXCEPTION 'a boost tops up the streamer credited on the order''s standing sale, from no more than its publisher''s share'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM creator_boosts WHERE order_id = g.order_id AND entry_group_id = p_group
                   AND creator_id = boost_line.account_id) THEN
      RAISE EXCEPTION 'a boost claims the streamer''s boost slot in creator_boosts in the same transaction (T18)'
        USING ERRCODE = 'check_violation';
    END IF;

  ELSIF g.kind = 'void' THEN
    expected := 0;
    IF NOT EXISTS (SELECT 1 FROM ledger_entries WHERE entry_group_id = p_group
                   AND reverses_entry_id IS NOT NULL AND amount_cents <> 0) THEN
      RAISE EXCEPTION 'a void moves a referral share that is still there' USING ERRCODE = 'check_violation';
    END IF;

  ELSIF g.kind = 'reattribution' THEN
    expected := 0;
    -- A self-purchase found after the sale (plan 13): the commission goes to the publisher and the
    -- referral share to the platform, as on any self-purchase (plan 5.2), and the boost is taken back.
    IF o.attribution IS DISTINCT FROM 'self_purchase' THEN
      RAISE EXCEPTION 'a reattribution follows a change of the order''s attribution from credited to self_purchase'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM ledger_entries WHERE entry_group_id = p_group
                   AND reverses_entry_id IS NOT NULL AND amount_cents <> 0) THEN
      RAISE EXCEPTION 'a reattribution moves a commission, referral or boost that is still there'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT string_agg(DISTINCT r.line, ', ') INTO bad
    FROM ledger_entries e
    JOIN ledger_entries r ON r.id = e.reverses_entry_id
    JOIN ledger_entry_groups rg ON rg.id = r.entry_group_id
    WHERE e.entry_group_id = p_group
      AND NOT ((rg.kind = 'sale' AND r.line IN ('commission', 'referral')) OR rg.kind = 'boost');
    IF bad IS NOT NULL THEN
      RAISE EXCEPTION 'a reattribution reverses only the commission, the referral and the boost (%)', bad
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM ledger_entries WHERE entry_group_id = p_group AND reverses_entry_id IS NULL
               AND line = 'publisher_share' AND account_id IS DISTINCT FROM o.publisher_id) THEN
      RAISE EXCEPTION 'a reattribution pays the game''s publisher' USING ERRCODE = 'check_violation';
    END IF;
    IF (SELECT coalesce(sum(e.amount_cents), 0) FROM ledger_entries e
        WHERE e.entry_group_id = p_group AND e.reverses_entry_id IS NULL AND e.line = 'publisher_share')
       <> -(SELECT coalesce(sum(e.amount_cents), 0) FROM ledger_entries e JOIN ledger_entries r ON r.id = e.reverses_entry_id
            WHERE e.entry_group_id = p_group AND r.line = 'commission')
       OR (SELECT coalesce(sum(e.amount_cents), 0) FROM ledger_entries e
           WHERE e.entry_group_id = p_group AND e.reverses_entry_id IS NULL AND e.line = 'platform_share')
       <> -(SELECT coalesce(sum(e.amount_cents), 0) FROM ledger_entries e JOIN ledger_entries r ON r.id = e.reverses_entry_id
            WHERE e.entry_group_id = p_group AND r.line = 'referral') THEN
      RAISE EXCEPTION 'a reattribution moves the commission to the publisher and the referral share to the platform'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (
      SELECT 1 FROM ledger_entries r JOIN ledger_entry_groups rg ON rg.id = r.entry_group_id
      WHERE rg.order_id = g.order_id AND r.reverses_entry_id IS NULL
        AND ((rg.kind = 'sale' AND r.line IN ('commission', 'referral')) OR rg.kind = 'boost')
        AND ledger_line_remaining(r.id) <> 0
    ) THEN
      RAISE EXCEPTION 'a reattribution leaves the order''s commission, referral and boost lines at zero'
        USING ERRCODE = 'check_violation';
    END IF;

  ELSIF g.kind IN ('refund', 'dispute_withdrawn') THEN
    IF o.n_cents <= 0 THEN
      -- Nothing was allocated (plan 5.2 step 5): only the company's fees.
      expected := 0;
    ELSIF NOT EXISTS (SELECT 1 FROM ledger_entry_groups WHERE order_id = g.order_id AND kind = 'sale') THEN
      RAISE EXCEPTION 'order % has N of % cents but no sale posted: post its sale before its %',
        g.order_id, o.n_cents, g.kind USING ERRCODE = 'check_violation';
    ELSIF n_line_count = 0 THEN
      -- Only fees, as for a dispute on an already refunded charge: nothing may be left to reverse.
      expected := 0;
    ELSE
      expected := -o.n_cents;
      SELECT string_agg(DISTINCT e.line, ', ') INTO bad
      FROM ledger_entries e
      JOIN ledger_entries r ON r.id = e.reverses_entry_id
      JOIN ledger_entry_groups rg ON rg.id = r.entry_group_id
      WHERE e.entry_group_id = p_group AND NOT ledger_is_fee(e.line)
        AND (r.reverses_entry_id IS NOT NULL OR rg.kind NOT IN ('sale', 'boost', 'void', 'reattribution', 'correction'));
      IF bad IS NOT NULL THEN
        RAISE EXCEPTION 'a % reverses the order''s own lines, not other reversals (%)',
          g.kind, bad USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM ledger_order_originals(g.order_id) WHERE remaining <> 0) THEN
      RAISE EXCEPTION 'a % leaves every line of the order at zero (full refunds only, P4)',
        g.kind USING ERRCODE = 'check_violation';
    END IF;

  ELSE
    -- refund_failed and dispute_reinstated put back what one refund or withdrawn dispute took.
    answered_kind := CASE g.kind WHEN 'refund_failed' THEN 'refund' ELSE 'dispute_withdrawn' END;
    SELECT count(DISTINCT r.entry_group_id), (array_agg(DISTINCT r.entry_group_id))[1],
           coalesce(bool_and(rg.kind = answered_kind), true)
      INTO answered_groups, answered_group, kinds_match
    FROM ledger_entries e
    JOIN ledger_entries r ON r.id = e.reverses_entry_id
    JOIN ledger_entry_groups rg ON rg.id = r.entry_group_id
    WHERE e.entry_group_id = p_group AND NOT ledger_is_fee(e.line);
    IF answered_groups > 1 OR NOT kinds_match THEN
      RAISE EXCEPTION 'a % negates the lines of one earlier % group', g.kind, answered_kind
        USING ERRCODE = 'check_violation';
    END IF;
    IF answered_groups = 1 THEN
      IF EXISTS (SELECT 1 FROM ledger_entries r WHERE r.entry_group_id = answered_group
                 AND NOT ledger_is_fee(r.line) AND ledger_line_remaining(r.id) <> 0) THEN
        RAISE EXCEPTION 'a % negates every line of the % group it answers', g.kind, answered_kind
          USING ERRCODE = 'check_violation';
      END IF;
      SELECT coalesce(sum(amount_cents), 0) INTO answered_total FROM ledger_entries
      WHERE entry_group_id = answered_group AND NOT ledger_is_fee(line);
      expected := -answered_total;
    ELSE
      -- Only fees: the refund or dispute it answers took only fees too.
      IF EXISTS (
        SELECT 1 FROM ledger_entries r JOIN ledger_entry_groups rg ON rg.id = r.entry_group_id
        WHERE rg.order_id = g.order_id AND rg.kind = answered_kind AND NOT ledger_is_fee(r.line)
          AND ledger_line_remaining(r.id) <> 0
      ) THEN
        RAISE EXCEPTION 'a % negates every line of the % group it answers', g.kind, answered_kind
          USING ERRCODE = 'check_violation';
      END IF;
      expected := 0;
    END IF;
  END IF;

  IF total <> expected THEN
    RAISE EXCEPTION 'ledger group % (%) sums to % cents but must sum to %', p_group, g.kind, total, expected
      USING ERRCODE = 'check_violation';
  END IF;

  -- Whatever was posted, nothing a streamer earns stands on an order that is not credited (plan
  -- 5.7), and on one that is, they earn: a failed refund or a won dispute on an order whose attribution
  -- has changed since brings its reattribution or its correction along.
  IF o.attribution IS DISTINCT FROM 'credited' AND EXISTS (
    SELECT 1 FROM ledger_order_originals(g.order_id) x
    WHERE x.line IN ('commission', 'referral', 'boost') AND x.remaining <> 0
  ) THEN
    RAISE EXCEPTION 'order % is not credited: post its reattribution in the same transaction', g.order_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF o.attribution IS NOT DISTINCT FROM 'credited' AND ledger_earns_nobody(g.order_id) THEN
    RAISE EXCEPTION 'order % is credited: post its correction in the same transaction', g.order_id
      USING ERRCODE = 'check_violation';
  END IF;
END
$$;
--> statement-breakpoint

-- As in 0102: a correction pays an inviter as a sale does.
CREATE OR REPLACE FUNCTION ledger_check_referrals(p_group uuid) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  g record;
  recruit uuid;
  paid_referrer uuid;
  kept_by uuid;
  put_back boolean;
BEGIN
  SELECT kind, order_id INTO g FROM ledger_entry_groups WHERE id = p_group;
  IF g.kind NOT IN ('sale', 'correction', 'refund_failed', 'dispute_reinstated', 'void') THEN
    RETURN;
  END IF;
  -- The code's owner has every commission of an order, however often it was corrected.
  SELECT e.account_id INTO recruit
  FROM ledger_entries e JOIN ledger_entry_groups sg ON sg.id = e.entry_group_id
  WHERE sg.order_id = g.order_id AND sg.kind IN ('sale', 'correction') AND e.line = 'commission'
  LIMIT 1;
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
  ELSIF g.kind IN ('sale', 'correction') THEN
    SELECT account_id INTO paid_referrer FROM ledger_entries WHERE entry_group_id = p_group AND line = 'referral';
    IF g.kind = 'correction' THEN
      -- A share that was paid and kept, whose loss the company gets back now, or bears still.
      SELECT share.account_id, z.id IS NOT NULL INTO kept_by, put_back
      FROM ledger_entries share
      JOIN ledger_entries borne ON borne.reverses_entry_id = share.id AND borne.line = 'referrer_absorbed'
      LEFT JOIN ledger_entries z ON z.reverses_entry_id = borne.id AND z.entry_group_id = p_group
      WHERE share.order_id = g.order_id AND share.line = 'referral' AND borne.amount_cents <> 0
        AND (z.id IS NOT NULL OR ledger_line_remaining(borne.id) <> 0)
      LIMIT 1;
      IF put_back THEN
        paid_referrer := kept_by;
      ELSIF kept_by = paid_referrer THEN
        RAISE EXCEPTION 'the referrer was paid this share before, and kept it: give the company back what it bore'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    IF paid_referrer IS DISTINCT FROM (
      SELECT CASE WHEN o.attribution = 'credited' THEN sale_referrer(recruit, o.created_at) END
      FROM orders o WHERE o.id = g.order_id
    ) THEN
      RAISE EXCEPTION 'a credited sale pays the referral share to the streamer''s referrer, and only while the referral counts (sale_referrer)'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM referral_voids WHERE referred_creator_id = recruit) AND EXISTS (
    SELECT 1
    FROM ledger_entries r
    JOIN ledger_entry_groups rg ON rg.id = r.entry_group_id
    WHERE rg.order_id = g.order_id AND rg.kind IN ('sale', 'correction') AND r.line = 'referral'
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
  FOR EACH ROW WHEN (NEW.kind IN ('sale', 'correction', 'refund_failed', 'dispute_reinstated', 'void'))
  EXECUTE FUNCTION ledger_referrals_followed();
--> statement-breakpoint

-- As in 0007, with a founder's correction.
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
     -- What a founder decided, no later match changes.
     AND NOT (OLD.attribution IS NOT DISTINCT FROM 'credited'
              AND NEW.attribution IS NOT DISTINCT FROM 'self_purchase'
              AND NOT EXISTS (SELECT 1 FROM order_corrections WHERE order_id = NEW.id))
     -- correct_attribution(), which asks for a founder and a reason.
     AND current_user <> 'sp_definer' THEN
    RAISE EXCEPTION 'order %''s attribution is fixed once its sale is posted; only a later self-purchase match or a founder''s correction changes it',
      NEW.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- As in 0004, and the other way round: whoever is credited again earns again.
CREATE OR REPLACE FUNCTION orders_attribution_settled() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  now_is text;
BEGIN
  IF NEW.attribution IS NOT DISTINCT FROM OLD.attribution THEN
    RETURN NULL;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('ledger-order:' || NEW.id::text, 0));
  SELECT attribution INTO now_is FROM orders WHERE id = NEW.id;
  IF now_is IS DISTINCT FROM 'credited' AND EXISTS (
    SELECT 1 FROM ledger_order_originals(NEW.id) x WHERE x.line IN ('commission', 'referral', 'boost')
      AND x.remaining <> 0
  ) THEN
    RAISE EXCEPTION 'order % is not credited: post its reattribution in the same transaction', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF now_is IS NOT DISTINCT FROM 'credited' AND ledger_earns_nobody(NEW.id) THEN
    RAISE EXCEPTION 'order % is credited: post its correction in the same transaction', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION audit_log_definer_actions() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.action IN ('referral.correct', 'referral.void', 'code.reassign', 'order.correct') AND current_user <> 'sp_definer'
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'only the definer functions write % entries', NEW.action USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

GRANT UPDATE (attribution, attribution_reasons) ON orders TO sp_definer;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ledger_order_originals(uuid), ledger_earns_nobody(uuid),
  ledger_line_remaining(uuid), ledger_current_xact() TO sp_definer;
--> statement-breakpoint
GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint

-- A founder says whose sale a paid order with a code is after all: `credited`, or nobody's, since it was
-- the streamer's own purchase or fraud, and then by which signs or of which kind. The posting that goes
-- with it comes in the same transaction (packages/db/src/sale-corrections.ts), if something of the
-- order stands.
CREATE FUNCTION correct_attribution(p_order uuid, p_to text, p_signs text[], p_reason text, p_founder uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  previous record;
BEGIN
  PERFORM definer_preconditions(p_reason, p_founder);
  SELECT o.attribution, o.attribution_reasons, o.creator_code_id, o.paid_at, k.creator_id INTO previous
  FROM orders o LEFT JOIN creator_codes k ON k.id = o.creator_code_id
  WHERE o.id = p_order FOR NO KEY UPDATE OF o;
  IF previous.paid_at IS NULL OR previous.creator_code_id IS NULL OR previous.attribution IS NULL THEN
    RAISE EXCEPTION 'only a paid order with a code can be corrected' USING ERRCODE = 'check_violation';
  END IF;
  IF previous.attribution = p_to THEN
    RAISE EXCEPTION 'the order is that already' USING ERRCODE = 'check_violation';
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
REVOKE ALL ON FUNCTION correct_attribution(uuid, text, text[], text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION correct_attribution(uuid, text, text[], text, uuid) TO sp_app;
--> statement-breakpoint
SET LOCAL ROLE sp_migrator;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM sp_definer;
