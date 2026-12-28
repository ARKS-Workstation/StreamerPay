-- Last review: the share of an invitation that a founder voided, in a sale that was taken back while the
-- payout with the share was at the bank. The company bore it then (plan 5.5, P4). When that payout comes
-- back, the share is the inviter's once more, and not paid; so the void takes it, and the company gets back
-- what it bore (Creator Terms 36.24). A sale that a founder's correction or a later match took back is never
-- put back for that, as one whose money went back is (`takeBorneShare`): the void has both lines itself.

-- As in 0121, and a void gives the company back what it bore of the share that it takes.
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
    WHEN 'void' THEN (e.line = 'void_transfer' AND (
      (e.reverses_entry_id IS NOT NULL AND e.amount_cents <= 0)
      OR (e.reverses_entry_id IS NULL AND e.account_type = 'platform' AND e.amount_cents >= 0)))
      OR (e.line = 'referrer_absorbed' AND e.reverses_entry_id IS NOT NULL AND e.amount_cents >= 0)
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
    -- What a refund or a dispute took is put back as a whole, or not at all, so there it stays.
    IF EXISTS (
      SELECT 1 FROM ledger_entries e
      JOIN ledger_entries borne ON borne.id = e.reverses_entry_id
      JOIN ledger_entry_groups bg ON bg.id = borne.entry_group_id
      WHERE e.entry_group_id = p_group AND e.line = 'referrer_absorbed'
        AND (bg.kind NOT IN ('reattribution', 'correction') OR NOT EXISTS (
          SELECT 1 FROM ledger_entries t WHERE t.entry_group_id = p_group AND t.line = 'void_transfer'
            AND t.reverses_entry_id = borne.reverses_entry_id AND t.amount_cents = -e.amount_cents))
    ) THEN
      RAISE EXCEPTION 'a void gives the company back what it bore of the share that it takes, and nothing else'
        USING ERRCODE = 'check_violation';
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
