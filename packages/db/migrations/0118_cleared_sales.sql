-- M2.19: when a streamer's sale clears (plan 5.3, 5.6; Creator Terms 10 and 11).

-- When the hourly job found that a credited sale had cleared: its refund window was over, all of its
-- money was with us, and nothing held it. Decided once, and with it whether the sale got the launch
-- boost. What came later is in the ledger.
ALTER TABLE orders ADD COLUMN cleared_at timestamptz
  CONSTRAINT orders_cleared CHECK (cleared_at IS NULL OR creator_code_id IS NOT NULL);
--> statement-breakpoint
GRANT UPDATE (cleared_at) ON orders TO sp_app;
--> statement-breakpoint
-- Those that the job still has to look at: about two weeks of sales.
CREATE INDEX orders_to_clear ON orders (paid_at)
  WHERE attribution = 'credited' AND cleared_at IS NULL AND status IN ('paid', 'partially_refunded');
