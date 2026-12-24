-- Checks on how replies are sorted (M1b.8, plan 11.3, 14.2): `reply_check` joins the kinds of the
-- founder queue. A few of the replies that the model sorted and code settled come to it each week,
-- since nobody would see a mistake the model was sure of.

ALTER TABLE founder_queue_items DROP CONSTRAINT founder_queue_items_kind_check;
--> statement-breakpoint
ALTER TABLE founder_queue_items ADD CONSTRAINT founder_queue_items_kind_check CHECK (kind IN (
  'fraud_flag', 'review_refund', 'reply', 'reconciliation', 'partial_refund', 'support', 'identity_check',
  'invariant', 'alert', 'reply_check'
));
