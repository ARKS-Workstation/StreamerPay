-- M2 review: money that goes back to a buyer, where the selling milestone had left gaps.

-- A sale of which all the money goes back, and is not there yet, pays nobody meanwhile (plan 5.5, 5.6;
-- Creator Terms 27.2).
ALTER TABLE hold_events DROP CONSTRAINT hold_events_reason_check;
--> statement-breakpoint
ALTER TABLE hold_events ADD CONSTRAINT hold_events_reason_check CHECK (reason IN (
  'radar_elevated', 'partial_refund', 'partial_dispute', 'refund_pending', 'fraud_review',
  'dispute_rate', 'bank_change', 'details_check', 'sanctions_match', 'tax_information', 'suspension',
  'first_payout_buyers'
));
--> statement-breakpoint
ALTER TABLE hold_events DROP CONSTRAINT hold_events_reason_subject;
--> statement-breakpoint
ALTER TABLE hold_events ADD CONSTRAINT hold_events_reason_subject CHECK (
  CASE
    WHEN reason IN ('radar_elevated', 'partial_refund', 'partial_dispute', 'refund_pending')
      THEN order_id IS NOT NULL
    WHEN reason = 'fraud_review' THEN true
    -- These hold a streamer's payouts as a whole.
    ELSE creator_id IS NOT NULL AND order_id IS NULL
  END
);
--> statement-breakpoint

-- A refund that we had decided on and never sent, since the bank had the money by then or it had gone
-- back some other way. It is the buyer's all the same if the bank is still to decide (plan 6.7). A
-- request that its buyer let lapse is `canceled` as well, and nobody owes anything for that one.
ALTER TABLE refunds
  ADD COLUMN called_off boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT refunds_called_off
    CHECK (NOT called_off OR (status = 'canceled' AND stripe_refund_id IS NULL)),
  -- How often Stripe has answered that it did not take it. It repeats an answer to the same request for a
  -- day, a failure of its own as well, so each number makes the next try another request.
  ADD COLUMN tries smallint NOT NULL DEFAULT 0 CHECK (tries >= 0);
--> statement-breakpoint

-- As in 0113, and also open while we owe its buyer an answer or their bank waits for ours: a refund
-- that the bank sent back and that a founder has not decided about (Refund Policy 9.6), and a dispute,
-- or a bank's question, that is not decided (plan 6.7). Whatever belongs to an open order stays when
-- its buyer deletes their account: their address, and the record of use that the bank gets to read.
CREATE OR REPLACE FUNCTION order_is_open(p_order uuid) RETURNS boolean
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM orders o WHERE o.id = p_order AND (
      o.status IN ('created', 'disputed')
      OR (o.status = 'paid' AND coalesce(o.n_cents, 1) > 0 AND NOT EXISTS (
        SELECT 1 FROM ledger_entry_groups g WHERE g.order_id = o.id AND g.kind = 'sale'
      ))
      OR EXISTS (
        SELECT 1 FROM refunds r WHERE r.order_id = o.id AND r.status IN ('requested', 'pending')
      )
      OR EXISTS (
        SELECT 1 FROM refunds r JOIN founder_queue_items q
          ON q.kind = 'failed_refund' AND q.subject = 'refund:' || r.id AND q.status = 'open'
        WHERE r.order_id = o.id AND r.status = 'failed'
      )
      OR EXISTS (
        SELECT 1 FROM disputes d WHERE d.order_id = o.id
          AND d.status NOT IN ('won', 'lost', 'prevented', 'warning_closed')
      )
    )
  )
$$;
--> statement-breakpoint
-- The functions that delete ask it too.
GRANT SELECT ON disputes TO sp_definer;
--> statement-breakpoint
-- Whether anything of somebody's is still open, asked for each deleted account every day.
CREATE INDEX orders_of_buyer ON orders (buyer_user_id);
