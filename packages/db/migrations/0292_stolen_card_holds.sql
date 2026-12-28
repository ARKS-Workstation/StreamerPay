-- Last review: a sale whose card was probably stolen is held for a reason of its own (Creator Terms 27.2 has
-- a row of its own for it). What a founder looks into about its streamer (fraud_review) is another question,
-- so a sale that waits for both has two holds, and each ends with its own answer.
ALTER TABLE hold_events DROP CONSTRAINT hold_events_reason_check;
--> statement-breakpoint
ALTER TABLE hold_events ADD CONSTRAINT hold_events_reason_check CHECK (reason IN (
  'radar_elevated', 'partial_refund', 'partial_dispute', 'refund_pending', 'stolen_card', 'fraud_review',
  'dispute_rate', 'bank_change', 'details_check', 'sanctions_match', 'tax_information', 'suspension',
  'first_payout_buyers'
));
--> statement-breakpoint
ALTER TABLE hold_events DROP CONSTRAINT hold_events_reason_subject;
--> statement-breakpoint
ALTER TABLE hold_events ADD CONSTRAINT hold_events_reason_subject CHECK (
  CASE
    WHEN reason IN ('radar_elevated', 'partial_refund', 'partial_dispute', 'refund_pending', 'stolen_card')
      THEN order_id IS NOT NULL
    WHEN reason = 'fraud_review' THEN true
    -- These hold a streamer's payouts as a whole.
    ELSE creator_id IS NOT NULL AND order_id IS NULL
  END
);
--> statement-breakpoint

-- The holds that stand: a sale has the new one, since the same day, if the flag about its card is open or
-- was confirmed. The old one goes on only where a flag about the streamer is open, and ends with that.
WITH held AS (
  SELECT last.order_id, last.created_at, EXISTS (
    SELECT FROM orders o
    JOIN creator_codes k ON k.id = o.creator_code_id
    JOIN founder_queue_items q ON q.subject = 'creator:' || k.creator_id::text
    WHERE o.id = last.order_id AND q.kind = 'fraud_flag' AND q.status = 'open'
  ) AS reviewed
  FROM (
    SELECT DISTINCT ON (order_id) order_id, action, created_at FROM hold_events
    WHERE reason = 'fraud_review' AND order_id IS NOT NULL AND creator_id IS NULL
    ORDER BY order_id, created_at DESC, id DESC
  ) last
  WHERE last.action = 'place' AND (
    SELECT q.status = 'open' OR q.resolution = 'confirm' FROM founder_queue_items q
    WHERE q.kind = 'fraud_flag' AND q.subject = 'order:' || last.order_id::text
    ORDER BY q.created_at DESC, q.id DESC LIMIT 1
  )
)
INSERT INTO hold_events (order_id, action, reason, actor, created_at)
SELECT order_id, 'place', 'stolen_card', 'system:settlement', created_at FROM held
UNION ALL
SELECT order_id, 'release', 'fraud_review', 'system:settlement',
  greatest(now(), created_at + interval '1 microsecond')
FROM held WHERE NOT reviewed;
