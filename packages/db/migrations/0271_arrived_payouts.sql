-- M2 review: a payout that was marked as failed, and whose transfer did arrive (plan 7.2 step 5, 7.3). Its
-- lines were free again, so the next batch would pay them a second time. A founder can say so now
-- (`markPayoutArrived`), and then it is paid, with its lines, as if it had never been marked.

-- As in 0192, and one that failed can be paid after all. The mark goes as a whole: the audit log keeps it.
-- That its transfer had left for the bank, `payouts_paid` asks.
CREATE OR REPLACE FUNCTION payouts_forward() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  batch_status text;
  arrived boolean := OLD.status = 'failed' AND NEW.status = 'paid';
BEGIN
  IF NEW.batch_id <> OLD.batch_id OR NEW.creator_id <> OLD.creator_id
     OR NEW.payout_profile_id <> OLD.payout_profile_id OR NEW.amount_cents <> OLD.amount_cents THEN
    RAISE EXCEPTION 'a payout keeps its batch, payee, profile and amount' USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD.exported_at IS NOT NULL AND NEW.exported_at IS DISTINCT FROM OLD.exported_at)
     OR (OLD.left_at IS NOT NULL AND (NEW.left_at IS NULL OR NEW.left_at < OLD.left_at))
     OR (OLD.paid_at IS NOT NULL AND (NEW.paid_at IS DISTINCT FROM OLD.paid_at
        OR NEW.bank_reference IS DISTINCT FROM OLD.bank_reference))
     OR (NOT arrived AND OLD.failed_at IS NOT NULL AND (NEW.failed_at IS DISTINCT FROM OLD.failed_at
        OR NEW.failure IS DISTINCT FROM OLD.failure OR NEW.failure_reason IS DISTINCT FROM OLD.failure_reason)) THEN
    RAISE EXCEPTION 'what became of a payout is written once' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF NOT (
    (OLD.status = 'included' AND NEW.status IN ('exported', 'failed'))
    OR (OLD.status = 'exported' AND NEW.status IN ('paid', 'failed'))
    OR (OLD.status = 'paid' AND NEW.status = 'failed')
    OR arrived
  ) THEN
    RAISE EXCEPTION 'a payout goes included, exported, then paid or failed (not % to %)', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT status INTO batch_status FROM payout_batches WHERE id = NEW.batch_id FOR SHARE;
  IF NEW.status = 'exported' AND batch_status NOT IN ('approved', 'exported') THEN
    RAISE EXCEPTION 'a payout is exported only from an approved batch' USING ERRCODE = 'check_violation';
  END IF;
  -- One that is not in a draft any more, and must not go to the bank either.
  IF OLD.status = 'included' AND NEW.status = 'failed' AND batch_status <> 'approved' THEN
    RAISE EXCEPTION 'a payout is taken out of an approved batch before it is exported'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'exported' AND batch_status <> 'exported' THEN
    RAISE EXCEPTION 'a payout is marked paid or failed only in an exported batch' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

-- As in 0011, and a payout that arrived after all has its lines again, unless another one has them by now
-- (`payout_items_one_open_per_line`).
CREATE OR REPLACE FUNCTION payout_items_check() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  payout_status text;
BEGIN
  SELECT status INTO payout_status FROM payouts WHERE id = NEW.payout_id FOR SHARE;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.payout_id <> OLD.payout_id OR NEW.ledger_entry_id <> OLD.ledger_entry_id
       OR (OLD.released_at IS NOT NULL AND NEW.released_at IS DISTINCT FROM OLD.released_at
           AND NOT (NEW.released_at IS NULL AND payout_status = 'paid')) THEN
      RAISE EXCEPTION 'a payout item is only ever released, once' USING ERRCODE = 'check_violation';
    END IF;
    -- Only a failed transfer gives its lines back (7.3).
    IF NEW.released_at IS NOT NULL AND OLD.released_at IS NULL AND payout_status IS DISTINCT FROM 'failed' THEN
      RAISE EXCEPTION 'a payout item is released only when its payout failed' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.released_at IS NOT NULL THEN
    RAISE EXCEPTION 'a payout item is added unreleased' USING ERRCODE = 'check_violation';
  END IF;
  IF payout_status IS DISTINCT FROM 'included' OR NOT EXISTS (
    SELECT 1 FROM payouts p JOIN payout_batches b ON b.id = p.batch_id WHERE p.id = NEW.payout_id AND b.status = 'draft'
  ) THEN
    RAISE EXCEPTION 'lines are added only to an included payout in a draft batch' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ledger_entries e JOIN payouts p ON p.id = NEW.payout_id
    WHERE e.id = NEW.ledger_entry_id AND e.account_type = 'creator' AND e.account_id = p.creator_id
  ) THEN
    RAISE EXCEPTION 'a payout pays only lines on its payee''s own account' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
