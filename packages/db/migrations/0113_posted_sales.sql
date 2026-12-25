-- M2.10: what a paid order leaves to share, and who gets it (plan 5.2, 6.4, 11.7).

-- The orders whose card fee Stripe has not said yet, and that have no sale because of it. The sweep
-- looks for them every ten minutes, and there are seldom any.
CREATE INDEX orders_unsettled ON orders (paid_at) WHERE paid_at IS NOT NULL AND n_cents IS NULL;
--> statement-breakpoint
-- A streamer has a first sale once, whichever of two sales is posted first.
CREATE UNIQUE INDEX funnel_events_first_sale ON funnel_events (subject_id, event)
  WHERE event IN ('creator.first_sale', 'creator.first_sale_cleared');
--> statement-breakpoint

-- As in 0102, but an order that left nothing to share (plan 5.2 step 5) is not open for that: no
-- sale of it is ever posted.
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
    )
  )
$$;
