-- M2.24: the fraud rules (plan 13, P28; Creator Terms 21.3, 27.1 and 27.2; packages/db/src/fraud-rules.ts).

-- Whether the streamer was live, on anything, when somebody bought with their code typed in, or had
-- been shortly before. Their streams of other games are stored nowhere, so it has to be noted at that
-- moment, to tell a coupon site from a stream (Creator Terms 27.1 (d)). Null for every other order, and
-- again once the rule needs it no longer.
ALTER TABLE orders ADD COLUMN streamer_live boolean;
--> statement-breakpoint
GRANT UPDATE (streamer_live) ON orders TO sp_app;
--> statement-breakpoint
CREATE INDEX orders_live_marks ON orders (paid_at) WHERE streamer_live IS NOT NULL;
--> statement-breakpoint
-- The latest orders of a code, for its share of refunds.
CREATE INDEX orders_code_paid ON orders (creator_code_id, paid_at)
  WHERE creator_code_id IS NOT NULL AND paid_at IS NOT NULL;
