-- M1a.19: waves pause (plan 11.2, P21, 3.8).
--
-- A wave pauses itself when its bounces pass 3% or its complaints pass 0.1% of the leads it has
-- emailed, and a founder can pause or resume one; the `lead_waves` kill switch pauses them all.
-- A paused wave's leads get nothing until it resumes. A wave that has not started can be
-- unscheduled: its leads go back to waiting, and the wave stays as a record.
ALTER TABLE lead_waves
  ADD COLUMN paused_at timestamptz,
  ADD COLUMN pause_reason text CHECK (pause_reason IS NULL OR length(pause_reason) BETWEEN 1 AND 500),
  -- The founder who paused it; null when it paused itself.
  ADD COLUMN paused_by uuid REFERENCES users (id),
  -- The bounces and complaints a founder saw when resuming it: it pauses itself again only on new
  -- ones, not at once on the same rate.
  ADD COLUMN acknowledged_bounces integer NOT NULL DEFAULT 0 CHECK (acknowledged_bounces >= 0),
  ADD COLUMN acknowledged_complaints integer NOT NULL DEFAULT 0 CHECK (acknowledged_complaints >= 0),
  -- Unscheduled before it started, by a founder, with a reason.
  ADD COLUMN cancelled_at timestamptz,
  ADD COLUMN cancel_reason text CHECK (cancel_reason IS NULL OR length(cancel_reason) BETWEEN 1 AND 500),
  ADD COLUMN cancelled_by uuid REFERENCES users (id);
--> statement-breakpoint
ALTER TABLE lead_waves ADD CONSTRAINT lead_waves_pause_reason
  CHECK ((paused_at IS NULL) = (pause_reason IS NULL) AND (paused_at IS NOT NULL OR paused_by IS NULL));
--> statement-breakpoint
ALTER TABLE lead_waves ADD CONSTRAINT lead_waves_cancel
  CHECK ((cancelled_at IS NULL) = (cancel_reason IS NULL)
         AND (cancelled_at IS NULL) = (cancelled_by IS NULL)
         AND (cancelled_at IS NULL OR paused_at IS NULL));
--> statement-breakpoint
-- The application writes only a wave's pause, acknowledgement and unscheduling; when it starts,
-- and who scheduled it, are a record.
REVOKE UPDATE ON lead_waves FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (paused_at, pause_reason, paused_by, acknowledged_bounces, acknowledged_complaints,
              cancelled_at, cancel_reason, cancelled_by) ON lead_waves TO sp_app;
--> statement-breakpoint
-- Each try that is about to ask Resend to send a message, recorded and committed before the
-- request, so a try that dies with the worker still leaves it. A try Resend certainly did not
-- accept (a rate limit, a refusal, a send the mailer stopped) is withdrawn. A message with a try
-- left may have been received: a later email for its step could be a second copy, so it is only
-- ever sent under its own key, within Resend's 24-hour key window from its first try. No foreign
-- key: the send's transaction holds the message's row lock while the try is recorded.
CREATE TABLE message_send_attempts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  message_id uuid NOT NULL,
  started_at timestamptz NOT NULL,
  withdrawn boolean NOT NULL DEFAULT false
);
--> statement-breakpoint
CREATE INDEX message_send_attempts_message ON message_send_attempts (message_id, started_at)
  WHERE NOT withdrawn;
--> statement-breakpoint
-- A sequence email whose send found its wave paused, or the switch off, is held back rather than
-- sent: 'paused'. Like a refusal on the first try it was never received, so it does not use up the
-- lead's step, and the sequence job queues it again once the wave runs. (One that may have reached
-- Resend is not cancelled: it waits under its own key until the hold lifts.)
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
