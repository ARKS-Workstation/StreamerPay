-- M2.11: payments that were probably made with a stolen card (plan 13, P28), and the refunds that we
-- make without being asked.

-- When a card network first said so. The payment goes back at once, and from then on nothing that waits
-- on the order's risk is let go by itself.
ALTER TABLE orders ADD COLUMN fraud_warned_at timestamptz;
--> statement-breakpoint
GRANT UPDATE (fraud_warned_at) ON orders TO sp_app;
--> statement-breakpoint

-- The payment that a refund gives back when it is not its order's own: the buyer paid twice, on two
-- pages of one order. No sale came of such a payment, so none is taken back with it.
ALTER TABLE refunds ADD COLUMN second_payment_id text CHECK (second_payment_id ~ '^pi_');
--> statement-breakpoint
-- We give a payment back once. What somebody does in Stripe's own dashboard is `external`.
CREATE UNIQUE INDEX refunds_one_of_ours ON refunds (order_id, coalesce(second_payment_id, ''))
  WHERE path <> 'external' AND status IN ('requested', 'pending', 'succeeded');
--> statement-breakpoint
-- Decided, and not at Stripe yet. There are seldom any.
CREATE INDEX refunds_unsent ON refunds (updated_at)
  WHERE status = 'pending' AND stripe_refund_id IS NULL;
