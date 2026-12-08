-- Ledger integrity checks (plan 4.2, 5.2-5.5, 5.7, 12.3-12.5, 13).
--
-- 1. Every posting balances at COMMIT: a sale sums to the order's N, a boost, void or
--    reattribution to 0, a refund or withdrawn dispute to minus N, a failed refund or reinstated
--    dispute to minus what it answers. Company fee lines sit outside N (plan 5.1): they are not
--    counted, and they never reverse or get reversed by an N line.
-- 2. A posting is written in one transaction, for one order, and holds only its own kinds of line:
--    - a sale (only when N > 0) pays a commission only on a credited order, to the creator whose
--      code it carries, and the game's publisher; a referred sale gives the platform nothing;
--    - a boost tops up the streamer credited on the order's standing sale, from its publisher, no
--      more than the publisher's share, with the boost slot claimed in the same transaction;
--    - a void moves referral lines to the platform;
--    - a reattribution moves a later-found self-purchase's commission to the publisher and its
--      referral share to the platform, and takes back the boost (plan 13);
--    - a refund or withdrawn dispute comes after the sale and reverses every sale, boost, void and
--      reattribution line of the order in full (v1 refunds are full refunds, P4: partial refunds
--      change this rule when they are built); with nothing left to reverse it carries only fees;
--    - a failed refund or reinstated dispute negates one refund or withdrawn dispute line for line.
-- 3. No reversal takes a line past zero. A reversal stays on its line's account and order, and each
--    kind of line is reversed only by its matching kind (an absorbed referrer share moves to the
--    company account, plan 5.5 step 2).
-- 4. A referral line is computed from a commission line of the same order, posted before it, never
--    from another referral (one level, plan 12.8).
-- 5. An order's attribution is fixed once its sale is posted, except a later self-purchase match,
--    which is posted as a reattribution in the same transaction.
--
-- The ledger is posted under READ COMMITTED. Postings for one order, and reversals of one line, are
-- serialized with transaction-level advisory locks, and each check reads the other transactions'
-- committed lines after taking the lock. REPEATABLE READ and SERIALIZABLE are refused: their
-- snapshot would hide a posting that committed while the transaction waited, and SSI does not
-- see a READ COMMITTED writer.

ALTER TABLE ledger_entry_groups DROP CONSTRAINT ledger_entry_groups_kind_check;
--> statement-breakpoint
ALTER TABLE ledger_entry_groups ADD CONSTRAINT ledger_entry_groups_kind_check CHECK (kind IN (
  'sale', 'boost', 'refund', 'refund_failed', 'dispute_withdrawn', 'dispute_reinstated', 'void', 'cost',
  'reattribution'
));
--> statement-breakpoint
ALTER TABLE ledger_entry_groups
  ADD CONSTRAINT ledger_entry_groups_order_required CHECK (kind = 'cost' OR order_id IS NOT NULL);
--> statement-breakpoint
-- The platform's and the publishers' shares sit on their own accounts.
ALTER TABLE ledger_entries
  ADD CONSTRAINT ledger_entries_platform_share_account CHECK (line <> 'platform_share' OR account_type = 'platform');
--> statement-breakpoint
ALTER TABLE ledger_entries
  ADD CONSTRAINT ledger_entries_publisher_share_account CHECK (line <> 'publisher_share' OR account_type = 'publisher');
--> statement-breakpoint
-- At most one allocation, one boost and one reattribution per order.
CREATE UNIQUE INDEX ledger_entry_groups_one_sale ON ledger_entry_groups (order_id) WHERE kind = 'sale';
--> statement-breakpoint
CREATE UNIQUE INDEX ledger_entry_groups_one_boost ON ledger_entry_groups (order_id) WHERE kind = 'boost';
--> statement-breakpoint
CREATE UNIQUE INDEX ledger_entry_groups_one_reattribution ON ledger_entry_groups (order_id)
  WHERE kind = 'reattribution';
--> statement-breakpoint

-- The top-level transaction that created a group, so a line can tell whether its group is from
-- this transaction. (A timestamp is not enough: transactions sent in one simple-query message share
-- one transaction_timestamp().) Savepoints report the top-level ID too.
ALTER TABLE ledger_entry_groups
  ADD COLUMN created_xact bigint NOT NULL DEFAULT pg_current_xact_id()::text::bigint;
--> statement-breakpoint
CREATE FUNCTION ledger_current_xact() RETURNS bigint
LANGUAGE sql VOLATILE
AS $$ SELECT pg_current_xact_id()::text::bigint $$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ledger_current_xact() TO sp_app, sp_definer;
--> statement-breakpoint
CREATE FUNCTION ledger_group_stamp() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.created_xact := ledger_current_xact();
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER ledger_entry_groups_stamp BEFORE INSERT ON ledger_entry_groups
  FOR EACH ROW EXECUTE FUNCTION ledger_group_stamp();
--> statement-breakpoint

-- Company fee lines: outside N, never mixed with N lines.
CREATE FUNCTION ledger_is_fee(p_line text) RETURNS boolean
LANGUAGE sql IMMUTABLE
AS $$ SELECT p_line IN ('unreturned_fee', 'dispute_fee', 'dispute_fee_returned') $$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ledger_is_fee(text) TO sp_app, sp_definer;
--> statement-breakpoint

-- What is left of a line: its amount, plus every line that reverses it, plus every line that
-- negates one of those (a failed refund or a won dispute puts money back, plan 5.5). Deeper chains
-- are refused by ledger_check_line_links, so this sum is exact.
CREATE FUNCTION ledger_line_remaining(p_entry uuid) RETURNS bigint
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT o.amount_cents
    + coalesce((SELECT sum(r.amount_cents) FROM ledger_entries r WHERE r.reverses_entry_id = o.id), 0)
    + coalesce((
        SELECT sum(z.amount_cents)
        FROM ledger_entries r JOIN ledger_entries z ON z.reverses_entry_id = r.id
        WHERE r.reverses_entry_id = o.id
      ), 0)
  FROM ledger_entries o WHERE o.id = p_entry
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ledger_line_remaining(uuid) TO sp_app, sp_definer;
--> statement-breakpoint

-- The order's lines that a refund must reverse: every line of its sale, boost, void and
-- reattribution groups that is not itself a reversal, with what is left of each.
CREATE FUNCTION ledger_order_originals(p_order uuid)
RETURNS TABLE (entry_id uuid, line text, remaining bigint)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT e.id, e.line, ledger_line_remaining(e.id)
  FROM ledger_entries e JOIN ledger_entry_groups g ON g.id = e.entry_group_id
  WHERE g.order_id = p_order AND g.kind IN ('sale', 'boost', 'void', 'reattribution')
    AND e.reverses_entry_id IS NULL
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ledger_order_originals(uuid) TO sp_app, sp_definer;
--> statement-breakpoint

CREATE FUNCTION ledger_check_group(p_group uuid) RETURNS void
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

  IF g.kind = 'sale' THEN
    expected := o.n_cents;
    IF o.n_cents <= 0 THEN
      RAISE EXCEPTION 'order % has N of % cents: post nothing and flag it (plan 5.2 step 5)', g.order_id, o.n_cents
        USING ERRCODE = 'check_violation';
    END IF;
    IF o.attribution IS NULL THEN
      RAISE EXCEPTION 'order % is attributed before its sale is posted', g.order_id
        USING ERRCODE = 'check_violation';
    END IF;
    -- A commission only on a credited order, to the creator whose code it carries (plan 5.2, 5.7).
    IF (SELECT count(*) FROM ledger_entries WHERE entry_group_id = p_group AND line = 'commission')
       <> (CASE WHEN o.attribution = 'credited' THEN 1 ELSE 0 END) THEN
      RAISE EXCEPTION 'a % order has % commission line', o.attribution,
        CASE WHEN o.attribution = 'credited' THEN 'exactly one' ELSE 'no' END
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM ledger_entries WHERE entry_group_id = p_group AND line = 'commission'
               AND account_id IS DISTINCT FROM o.code_creator_id) THEN
      RAISE EXCEPTION 'the commission goes to the creator whose code the order carries'
        USING ERRCODE = 'check_violation';
    END IF;
    IF (SELECT count(*) FROM ledger_entries WHERE entry_group_id = p_group AND line = 'publisher_share'
        AND account_id = o.publisher_id) <> 1
       OR (SELECT count(*) FROM ledger_entries WHERE entry_group_id = p_group AND line = 'publisher_share') <> 1
       OR (SELECT count(*) FROM ledger_entries WHERE entry_group_id = p_group AND line = 'platform_share') <> 1
       OR (SELECT count(*) FROM ledger_entries WHERE entry_group_id = p_group AND line = 'referral') > 1 THEN
      RAISE EXCEPTION 'a sale has one platform line, one line for the game''s publisher and at most one referral'
        USING ERRCODE = 'check_violation';
    END IF;
    -- The referrer's 5% is the platform's 5% (plan 5.2): a referred sale gives the platform nothing.
    IF EXISTS (SELECT 1 FROM ledger_entries WHERE entry_group_id = p_group AND line = 'referral')
       AND EXISTS (SELECT 1 FROM ledger_entries WHERE entry_group_id = p_group AND line = 'platform_share'
                   AND amount_cents <> 0) THEN
      RAISE EXCEPTION 'a referred sale gives the platform nothing' USING ERRCODE = 'check_violation';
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
        WHERE sg.order_id = g.order_id AND sg.kind = 'sale'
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
        AND (r.reverses_entry_id IS NOT NULL OR rg.kind NOT IN ('sale', 'boost', 'void', 'reattribution'));
      IF bad IS NOT NULL THEN
        RAISE EXCEPTION 'a % reverses the order''s sale, boost, void and reattribution lines, not other reversals (%)',
          g.kind, bad USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM ledger_order_originals(g.order_id) WHERE remaining <> 0) THEN
      RAISE EXCEPTION 'a % leaves every sale, boost, void and reattribution line of the order at zero (full refunds only, P4)',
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
  -- 5.7): a failed refund or a won dispute on a reattributed order brings its reattribution along.
  IF o.attribution IS DISTINCT FROM 'credited' AND EXISTS (
    SELECT 1 FROM ledger_order_originals(g.order_id) x
    WHERE x.line IN ('commission', 'referral', 'boost') AND x.remaining <> 0
  ) THEN
    RAISE EXCEPTION 'order % is not credited: post its reattribution in the same transaction', g.order_id
      USING ERRCODE = 'check_violation';
  END IF;
END
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ledger_check_group(uuid) TO sp_app, sp_definer;
--> statement-breakpoint

CREATE FUNCTION ledger_group_balanced() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_TABLE_NAME = 'ledger_entry_groups' THEN
    PERFORM ledger_check_group(NEW.id);
  ELSE
    PERFORM ledger_check_group(NEW.entry_group_id);
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- Checked at COMMIT, once the whole posting is in.
CREATE CONSTRAINT TRIGGER ledger_entry_groups_balanced
  AFTER INSERT ON ledger_entry_groups
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_group_balanced();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER ledger_entries_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_group_balanced();
--> statement-breakpoint

CREATE FUNCTION ledger_check_line_links() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  original record;
  remaining bigint;
  source record;
BEGIN
  -- A posting is written whole in one transaction; nothing is added to it later.
  IF (SELECT created_xact FROM ledger_entry_groups WHERE id = NEW.entry_group_id) IS DISTINCT FROM ledger_current_xact() THEN
    RAISE EXCEPTION 'lines are added to a posting only in the transaction that creates it'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.reverses_entry_id IS NOT NULL THEN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'post to the ledger under READ COMMITTED' USING ERRCODE = 'check_violation';
    END IF;
    -- Reversals of one line run one at a time; the statements below then see the others' lines.
    PERFORM pg_advisory_xact_lock(hashtextextended('ledger-reversal:' || NEW.reverses_entry_id::text, 0));

    SELECT o.account_type, o.account_id, o.line, o.order_id, o.reverses_entry_id AS reverses,
           (p.reverses_entry_id IS NOT NULL) AS reverses_a_reversal
      INTO original
    FROM ledger_entries o LEFT JOIN ledger_entries p ON p.id = o.reverses_entry_id
    WHERE o.id = NEW.reverses_entry_id;

    IF original.line IS NULL THEN
      RAISE EXCEPTION 'line % is posted before a line that reverses it', NEW.reverses_entry_id
        USING ERRCODE = 'check_violation';
    END IF;
    IF original.reverses_a_reversal THEN
      RAISE EXCEPTION 'line % already puts back a reversal; reverse the original line instead',
        NEW.reverses_entry_id USING ERRCODE = 'check_violation';
    END IF;
    IF original.order_id IS DISTINCT FROM NEW.order_id THEN
      RAISE EXCEPTION 'a reversal belongs to the order of the line it reverses' USING ERRCODE = 'check_violation';
    END IF;

    -- Which line reverses which (plan 5.5, 12.3-12.5).
    IF NOT (CASE
      WHEN original.line IN ('commission', 'platform_share', 'publisher_share', 'boost') THEN NEW.line = 'reversal'
      WHEN original.line = 'referral' THEN NEW.line IN ('referral_reversal', 'referrer_absorbed', 'void_transfer')
      -- Only the platform's side of a void is reversed (by a later refund); a void is never undone.
      WHEN original.line = 'void_transfer' THEN NEW.line = 'reversal' AND original.reverses IS NULL
      -- A reversal, and a company fee, is negated by a line of its own kind.
      ELSE NEW.line = original.line
    END) THEN
      RAISE EXCEPTION 'a % line cannot reverse a % line', NEW.line, original.line
        USING ERRCODE = 'check_violation';
    END IF;

    -- Only a referral's reversal may move, to the company, when the referrer was already paid.
    IF NOT (NEW.line = 'referrer_absorbed' AND original.line = 'referral')
       AND (NEW.account_type IS DISTINCT FROM original.account_type
            OR NEW.account_id IS DISTINCT FROM original.account_id) THEN
      RAISE EXCEPTION 'a reversal stays on the account of the line it reverses' USING ERRCODE = 'check_violation';
    END IF;

    remaining := ledger_line_remaining(NEW.reverses_entry_id);
    IF (remaining > 0 AND (NEW.amount_cents > 0 OR remaining + NEW.amount_cents < 0))
      OR (remaining < 0 AND (NEW.amount_cents < 0 OR remaining + NEW.amount_cents > 0))
      OR (remaining = 0 AND NEW.amount_cents <> 0) THEN
      RAISE EXCEPTION 'reversing % cents of line % would take it past zero (% cents left)',
        NEW.amount_cents, NEW.reverses_entry_id, remaining
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.source_entry_id IS NOT NULL THEN
    SELECT line, account_id, order_id INTO source FROM ledger_entries WHERE id = NEW.source_entry_id;
    IF source.line IS NULL THEN
      RAISE EXCEPTION 'the commission line is posted before the referral computed from it'
        USING ERRCODE = 'check_violation';
    END IF;
    IF source.line <> 'commission' THEN
      RAISE EXCEPTION 'a referral is computed only from a commission line (one level)'
        USING ERRCODE = 'check_violation';
    END IF;
    IF source.order_id IS DISTINCT FROM NEW.order_id THEN
      RAISE EXCEPTION 'a referral and its commission belong to the same order' USING ERRCODE = 'check_violation';
    END IF;
    IF source.account_id IS NOT DISTINCT FROM NEW.account_id THEN
      RAISE EXCEPTION 'a streamer cannot earn a referral share on their own sale' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER ledger_entries_links
  BEFORE INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_check_line_links();
--> statement-breakpoint

-- An order's attribution is fixed once its sale is posted. The one change allowed is a later
-- self-purchase match (plan 13), and the same transaction posts the reattribution.
CREATE FUNCTION orders_attribution_fixed() RETURNS trigger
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
CREATE TRIGGER orders_attribution_fixed BEFORE UPDATE OF attribution ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_attribution_fixed();
--> statement-breakpoint
CREATE FUNCTION orders_attribution_settled() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.attribution IS NOT DISTINCT FROM OLD.attribution THEN
    RETURN NULL;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('ledger-order:' || NEW.id::text, 0));
  IF (SELECT attribution FROM orders WHERE id = NEW.id) IS DISTINCT FROM 'credited' AND EXISTS (
    SELECT 1 FROM ledger_order_originals(NEW.id) x WHERE x.line IN ('commission', 'referral', 'boost')
      AND x.remaining <> 0
  ) THEN
    RAISE EXCEPTION 'order % is not credited: post its reattribution in the same transaction', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER orders_attribution_settled
  AFTER UPDATE OF attribution ON orders
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION orders_attribution_settled();
