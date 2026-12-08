-- Ledger integrity checks (plan 4.2, 5.2-5.5, 12.5):
-- 1. Every posting balances at COMMIT. A sale sums to the order's N, a boost or void to 0, a refund
--    or withdrawn dispute to minus N, a failed refund or reinstated dispute to plus N. Company fee
--    lines sit outside N (plan 5.1) and are not counted.
-- 2. Each kind of posting holds only its own kinds of line, all for the posting's order.
-- 3. No reversal takes the line it reverses past zero, and a reversal stays on that line's account
--    (an absorbed referrer share moves to the company account, plan 5.5).
-- 4. A referral line is computed from a commission line of the same order, never from another
--    referral (one level, plan 12.8).
-- v1 refunds are full refunds (P4). When partial refunds are built, rule 1 changes for refunds.

-- At most one allocation and one boost per order (plan 5.7 nightly invariants, enforced here).
CREATE UNIQUE INDEX ledger_entry_groups_one_sale ON ledger_entry_groups (order_id) WHERE kind = 'sale';
--> statement-breakpoint
CREATE UNIQUE INDEX ledger_entry_groups_one_boost ON ledger_entry_groups (order_id) WHERE kind = 'boost';
--> statement-breakpoint

CREATE FUNCTION ledger_check_group(p_group uuid) RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  g record;
  line_count integer;
  total bigint;
  n bigint;
  expected bigint;
  bad text;
BEGIN
  SELECT kind, order_id INTO g FROM ledger_entry_groups WHERE id = p_group;

  SELECT count(*),
         coalesce(sum(amount_cents) FILTER (
           WHERE line NOT IN ('unreturned_fee', 'dispute_fee', 'dispute_fee_returned')), 0)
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
    WHEN 'void' THEN e.line = 'void_transfer'
    WHEN 'cost' THEN e.line IN ('unreturned_fee', 'dispute_fee', 'dispute_fee_returned')
    -- refund, refund_failed, dispute_withdrawn, dispute_reinstated: reversals, plus company fees.
    ELSE (e.line IN ('reversal', 'referral_reversal', 'referrer_absorbed') AND e.reverses_entry_id IS NOT NULL)
      OR e.line IN ('unreturned_fee', 'dispute_fee', 'dispute_fee_returned')
  END;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'a % group cannot hold these lines as posted: %', g.kind, bad
      USING ERRCODE = 'check_violation';
  END IF;

  IF g.kind = 'cost' THEN
    RETURN;
  ELSIF g.kind IN ('boost', 'void') THEN
    expected := 0;
  ELSE
    IF g.order_id IS NULL THEN
      RAISE EXCEPTION 'a % group needs an order', g.kind USING ERRCODE = 'check_violation';
    END IF;
    SELECT n_cents INTO n FROM orders WHERE id = g.order_id;
    IF n IS NULL THEN
      RAISE EXCEPTION 'order % has no N yet, so nothing can be posted for it', g.order_id
        USING ERRCODE = 'check_violation';
    END IF;
    expected := CASE WHEN g.kind IN ('sale', 'refund_failed', 'dispute_reinstated') THEN n ELSE -n END;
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

-- What is left of a line: its amount, plus every line that reverses it, plus every line that
-- reverses one of those (a failed refund or a won dispute puts money back, plan 5.5). Deeper
-- chains are refused by ledger_check_line_links, so this sum is exact.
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
    -- Two reversals of one line must not both see the line unreversed. The lock below serializes
    -- them; under READ COMMITTED each later statement here sees the other's committed line, and
    -- under SERIALIZABLE a conflict aborts one. A REPEATABLE READ snapshot would hide it.
    IF current_setting('transaction_isolation') = 'repeatable read' THEN
      RAISE EXCEPTION 'post reversals under READ COMMITTED or SERIALIZABLE, not REPEATABLE READ'
        USING ERRCODE = 'check_violation';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('ledger-reversal:' || NEW.reverses_entry_id::text, 0));

    SELECT o.account_type, o.account_id, o.line, o.order_id,
           (p.reverses_entry_id IS NOT NULL) AS reverses_a_reversal
      INTO original
    FROM ledger_entries o LEFT JOIN ledger_entries p ON p.id = o.reverses_entry_id
    WHERE o.id = NEW.reverses_entry_id;

    IF original.reverses_a_reversal THEN
      RAISE EXCEPTION 'line % already puts back a reversal; reverse the original line instead',
        NEW.reverses_entry_id USING ERRCODE = 'check_violation';
    END IF;
    IF original.order_id IS DISTINCT FROM NEW.order_id THEN
      RAISE EXCEPTION 'a reversal belongs to the order of the line it reverses' USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.line = 'referrer_absorbed' THEN
      -- The company takes a paid referrer share's reversal (plan 5.5 step 2, T23).
      IF original.line NOT IN ('referral', 'referrer_absorbed') THEN
        RAISE EXCEPTION 'referrer_absorbed may only reverse a referral line' USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NEW.account_type IS DISTINCT FROM original.account_type
      OR NEW.account_id IS DISTINCT FROM original.account_id THEN
      RAISE EXCEPTION 'a reversal stays on the account of the line it reverses' USING ERRCODE = 'check_violation';
    ELSIF original.line = 'referral' AND NEW.line NOT IN ('referral_reversal', 'void_transfer') THEN
      RAISE EXCEPTION 'a referral line is reversed by referral_reversal, referrer_absorbed or void_transfer'
        USING ERRCODE = 'check_violation';
    ELSIF NEW.line = 'referral_reversal' AND original.line NOT IN ('referral', 'referral_reversal') THEN
      RAISE EXCEPTION 'referral_reversal may only reverse a referral line' USING ERRCODE = 'check_violation';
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
    SELECT line, account_type, account_id, order_id INTO source
    FROM ledger_entries WHERE id = NEW.source_entry_id;
    IF source.line IS DISTINCT FROM 'commission' THEN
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
