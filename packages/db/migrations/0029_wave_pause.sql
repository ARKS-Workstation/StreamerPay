-- M1a.19: waves pause (plan 11.2, P21, 3.8).
--
-- A wave pauses itself when its bounces pass 3% or its complaints pass 0.1% of the leads it has
-- emailed, and a founder can pause or resume one; the `lead_waves` kill switch pauses them all.
-- A paused wave's leads get nothing until it resumes.
ALTER TABLE lead_waves
  ADD COLUMN paused_at timestamptz,
  ADD COLUMN pause_reason text CHECK (pause_reason IS NULL OR length(pause_reason) BETWEEN 1 AND 500),
  -- The founder who paused it; null when it paused itself.
  ADD COLUMN paused_by uuid REFERENCES users (id),
  -- The bounces and complaints a founder saw when resuming it: it pauses itself again only on new
  -- ones, not at once on the same rate.
  ADD COLUMN acknowledged_bounces integer NOT NULL DEFAULT 0 CHECK (acknowledged_bounces >= 0),
  ADD COLUMN acknowledged_complaints integer NOT NULL DEFAULT 0 CHECK (acknowledged_complaints >= 0);
--> statement-breakpoint
ALTER TABLE lead_waves ADD CONSTRAINT lead_waves_pause_reason
  CHECK ((paused_at IS NULL) = (pause_reason IS NULL) AND (paused_at IS NOT NULL OR paused_by IS NULL));
--> statement-breakpoint
-- A sequence email whose send found its wave paused, or the switch off, is held back rather than
-- sent: 'paused'. Like a refusal on the first try it was never received, so it does not use up the
-- lead's step, and the sequence job queues it again once the wave runs.
ALTER TABLE messages DROP CONSTRAINT messages_cancel_reason_check;
--> statement-breakpoint
ALTER TABLE messages ADD CONSTRAINT messages_cancel_reason_check CHECK (cancel_reason IN (
  'streamer_action', 'unsubscribed', 'opted_out', 'bounce', 'complaint', 'manual', 'nudge_gap',
  'refused', 'not_a_streamer', 'refused_maybe_sent', 'send_failed', 'paused'
));
--> statement-breakpoint
DROP INDEX messages_lead_id_sequence_step_key;
--> statement-breakpoint
CREATE UNIQUE INDEX messages_lead_id_sequence_step_key ON messages (lead_id, sequence_step)
  WHERE cancel_reason IS NULL OR cancel_reason NOT IN ('refused', 'paused');
