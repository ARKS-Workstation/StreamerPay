-- M2.9: why an order counts as its streamer's own purchase, and earns them nothing (plan 6.2, 13, T53).
-- A founder needs it to answer a streamer who objects (Creator Terms 8.4). The streamer is not shown it:
-- it says something about the buyer.
ALTER TABLE orders
  ADD COLUMN attribution_reasons text[],
  ADD CONSTRAINT orders_attribution_reasons CHECK (
    CASE WHEN attribution IS NOT DISTINCT FROM 'self_purchase'
      THEN attribution_reasons IS NOT NULL AND cardinality(attribution_reasons) > 0
        AND attribution_reasons <@ ARRAY['account', 'card', 'device', 'ip', 'payout_name']
      ELSE attribution_reasons IS NULL
    END
  );
--> statement-breakpoint
GRANT UPDATE (attribution_reasons) ON orders TO sp_app;
