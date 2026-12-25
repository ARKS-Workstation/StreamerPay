-- M1b.36: what somebody did after an email that was written from a variant (plan 11.6, P25, T34).
-- They wrote to us or signed in, the fast signals that a variant is measured by; or they
-- unsubscribed or paused our emails, which counts against it. It is written down as it happens,
-- because it cannot be read back later: sessions are deleted, a suppression keeps the first
-- unsubscribe alone, and `lead.engaged` is recorded once for each lead. A complaint names its email
-- by itself (`email_harm`). Nothing is filled in for emails of before: none was ever sent.
CREATE TABLE message_reactions (
  -- The record goes with the email.
  message_id uuid NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  reaction text NOT NULL CHECK (reaction IN ('replied', 'signed_in', 'unsubscribed', 'paused')),
  at timestamptz NOT NULL,
  PRIMARY KEY (message_id, reaction)
);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON message_reactions FROM sp_app;
--> statement-breakpoint

-- A variant that does harm comes to the founders, who retire it or keep it (P25).
ALTER TABLE founder_queue_items DROP CONSTRAINT founder_queue_items_kind_check;
--> statement-breakpoint
ALTER TABLE founder_queue_items ADD CONSTRAINT founder_queue_items_kind_check CHECK (kind IN (
  'fraud_flag', 'review_refund', 'reply', 'reconciliation', 'partial_refund', 'support', 'identity_check',
  'invariant', 'alert', 'reply_check', 'email_unblock', 'variant_harm'
));
--> statement-breakpoint

-- A draft can be retired too, as the console offers: nobody approved it, and the rule of 0010 that
-- everything but a draft has an approval refused that.
ALTER TABLE message_variants DROP CONSTRAINT message_variants_check;
--> statement-breakpoint
ALTER TABLE message_variants ADD CONSTRAINT message_variants_approval
  CHECK (status = 'retired' OR (status = 'approved') = (approved_by IS NOT NULL));
