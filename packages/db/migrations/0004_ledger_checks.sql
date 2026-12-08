-- Ledger integrity checks (plan 4.2, 5.2-5.5, 5.7, 12.3-12.5).
--
-- 1. Every posting balances at COMMIT: a sale sums to the order's N, a boost or void to 0, a refund
--    or withdrawn dispute to minus N, a failed refund or reinstated dispute to plus N. Company fee
--    lines sit outside N (plan 5.1) and are not counted.
-- 2. Each kind of posting holds only its own kinds of line, all for one order:
--    - a sale pays the creator whose code the order carries, only on a credited order, and the
--      game's publisher; a referred sale pays the referrer the platform's 5%;
--    - a boost tops up the streamer credited on the order's standing sale, from its publisher;
--    - a void moves referral lines to the platform;
--    - a refund or withdrawn dispute reverses every sale, boost and void line of the order in full
--      (v1 refunds are full refunds, P4: partial refunds change this rule when they are built);
--    - a failed refund or reinstated dispute negates one refund or withdrawn dispute line for line.
-- 3. No reversal takes a line past zero. A reversal stays on its line's account and order, and each
--    kind of line is reversed only by its matching kind (an absorbed referrer share moves to the
--    company account, plan 5.5 step 2).
-- 4. A referral line is computed from a commission line of the same order, never from another
--    referral (one level, plan 12.8).
--
-- The ledger is posted under READ COMMITTED. Postings for one order, and reversals of one line, are
-- serialized with transaction-level advisory locks, and each check reads the other transactions'
-- committed lines after taking the lock. REPEATABLE READ and SERIALIZABLE are refused: their
-- snapshot would hide a posting that committed while the transaction waited, and SSI does not
-- see a READ COMMITTED writer.

ALTER TABLE ledger_entry_groups
  ADD CONSTRAINT ledger_entry_groups_order_required CHECK (kind = 'cost' OR order_id IS NOT NULL);
--> statement-breakpoint
-- At most one allocation and one boost per order (plan 5.7 nightly invariants, enforced here).
CREATE UNIQUE INDEX ledger_entry_groups_one_sale ON ledger_entry_groups (order_id) WHERE kind = 'sale';
--> statement-breakpoint
CREATE UNIQUE INDEX ledger_entry_groups_one_boost ON ledger_entry_groups (order_id) WHERE kind = 'boost';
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

CREATE FUNCTION ledger_check_group(p_group uuid) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  g record;
  o record;
  line_count integer;
  total bigint;
  expected bigint;
  bad text;
  answered_kind text;
  answered_groups integer;
  answered_group uuid;
  kinds_match boolean;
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

  SELECT count(*), coalesce(sum(amount_cents) FILTER (WHERE NOT ledger_is_fee(line)), 0)
    INTO line_count, total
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
    -- A top-up to the streamer credited on the order's sale, from that sale's publisher, while the
    -- sale stands (plan 5.3).
    IF EXISTS (
      SELECT 1 FROM ledger_entries e WHERE e.entry_group_id = p_group AND NOT EXISTS (
        SELECT 1 FROM ledger_entries s JOIN ledger_entry_groups sg ON sg.id = s.entry_group_id
        WHERE sg.order_id = g.order_id AND sg.kind = 'sale'
          AND s.line = CASE e.line WHEN 'boost' THEN 'commission' ELSE 'publisher_share' END
          AND s.account_id = e.account_id
          AND ledger_line_remaining(s.id) = s.amount_cents)
    ) THEN
      RAISE EXCEPTION 'a boost tops up the streamer credited on the order''s standing sale, from its publisher'
        USING ERRCODE = 'check_violation';
    END IF;

  ELSIF g.kind = 'void' THEN
    expected := 0;

  ELSE
    -- An order with nothing allocated (N <= 0, plan 5.2 step 5) can only carry company fees.
    IF NOT EXISTS (SELECT 1 FROM ledger_entry_groups WHERE order_id = g.order_id AND kind = 'sale') THEN
      expected := 0;
    ELSE
      expected := CASE WHEN g.kind IN ('refund_failed', 'dispute_reinstated') THEN o.n_cents ELSE -o.n_cents END;
    END IF;

    IF g.kind IN ('refund', 'dispute_withdrawn') THEN
      SELECT string_agg(DISTINCT e.line, ', ') INTO bad
      FROM ledger_entries e
      JOIN ledger_entries r ON r.id = e.reverses_entry_id
      JOIN ledger_entry_groups rg ON rg.id = r.entry_group_id
      WHERE e.entry_group_id = p_group AND NOT ledger_is_fee(e.line)
        AND (r.reverses_entry_id IS NOT NULL OR rg.kind NOT IN ('sale', 'boost', 'void'));
      IF bad IS NOT NULL THEN
        RAISE EXCEPTION 'a % reverses the order''s sale, boost and void lines, not other reversals (%)',
          g.kind, bad USING ERRCODE = 'check_violation';
      END IF;
      IF EXISTS (
        SELECT 1 FROM ledger_entries r JOIN ledger_entry_groups rg ON rg.id = r.entry_group_id
        WHERE rg.order_id = g.order_id AND rg.kind IN ('sale', 'boost', 'void')
          AND r.reverses_entry_id IS NULL AND ledger_line_remaining(r.id) <> 0
      ) THEN
        RAISE EXCEPTION 'a % leaves every sale, boost and void line of the order at zero (full refunds only, P4)',
          g.kind USING ERRCODE = 'check_violation';
      END IF;
    ELSE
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
      IF answered_groups = 1 AND EXISTS (
        SELECT 1 FROM ledger_entries r WHERE r.entry_group_id = answered_group
          AND NOT ledger_is_fee(r.line) AND ledger_line_remaining(r.id) <> 0
      ) THEN
        RAISE EXCEPTION 'a % negates every line of the % group it answers', g.kind, answered_kind
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

  IF total <> expected THEN
    RAISE EXCEPTION 'ledger group % (%) sums to % cents but must sum to %', p_group, g.kind, total, expected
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
-- Checked at COMMIT, once the whole posting is in: on the group (so an empty group fails) and on
-- each line (so a line added to an older group cannot unbalance it).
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
