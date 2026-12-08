-- M1a.13: the send pipeline's record of a message that did not go (plan 4.1 messages, 3.7, T32).
--
-- A queued message ends sent (sent_at, then provider_id) or cancelled. `cancel_reason` says why:
-- the streamer's own action made a queued nudge moot (T32); the send policy stopped it (an
-- unsubscribe, a switched-off kind, a bounce, a complaint or a founder's stop); another nudge had
-- taken the gap (T32); or the message could not be sent at all (an unknown template, or a message
-- the mailer or Resend refused), which also alerts the founders.
ALTER TABLE messages ADD COLUMN cancel_reason text CHECK (cancel_reason IN (
  'streamer_action', 'unsubscribed', 'opted_out', 'bounce', 'complaint', 'manual', 'nudge_gap',
  'refused'
));
--> statement-breakpoint
UPDATE messages SET cancel_reason = 'streamer_action' WHERE cancelled_at IS NOT NULL;
--> statement-breakpoint
ALTER TABLE messages ADD CONSTRAINT messages_cancel_reason
  CHECK ((cancelled_at IS NULL) = (cancel_reason IS NULL));
--> statement-breakpoint
-- The reason is part of the record: fixed once the message is sent or cancelled.
CREATE OR REPLACE FUNCTION messages_sent_fixed() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF (OLD.sent_at IS NOT NULL OR OLD.cancelled_at IS NOT NULL) AND (
    NEW.sent_at IS DISTINCT FROM OLD.sent_at OR NEW.recipient <> OLD.recipient OR NEW.kind <> OLD.kind
    OR NEW.creator_id IS DISTINCT FROM OLD.creator_id OR NEW.lead_id IS DISTINCT FROM OLD.lead_id
    OR NEW.sequence_step IS DISTINCT FROM OLD.sequence_step OR NEW.template_id <> OLD.template_id
    OR NEW.variant_id IS DISTINCT FROM OLD.variant_id OR NEW.idempotency_key <> OLD.idempotency_key
    OR NEW.created_at <> OLD.created_at OR NEW.gate_until IS DISTINCT FROM OLD.gate_until
    OR NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at
    OR NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason
    OR (OLD.provider_id IS NOT NULL AND NEW.provider_id IS DISTINCT FROM OLD.provider_id)
  ) THEN
    RAISE EXCEPTION 'a sent or cancelled message is a record and does not change' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- Messages still to send, oldest first: what the console and the watchdog look at.
CREATE INDEX messages_unsent ON messages (created_at) WHERE sent_at IS NULL AND cancelled_at IS NULL;
