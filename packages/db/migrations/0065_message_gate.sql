-- The message gate (plan 11.4, T32, T33, AT-44 to AT-46). A nudge that the gate stops is cancelled
-- with its reason. Three are new: the `agent_nudges` switch is off, the account is suspended or
-- closed, and 'maybe_sent': it was stopped after a try that Resend may have accepted, so it counts
-- as a nudge they got and holds the 14 days like one (`nudgeFacts`).
ALTER TABLE messages DROP CONSTRAINT messages_cancel_reason_check;
--> statement-breakpoint
ALTER TABLE messages ADD CONSTRAINT messages_cancel_reason_check CHECK (cancel_reason IN (
  'streamer_action', 'unsubscribed', 'opted_out', 'bounce', 'complaint', 'manual', 'nudge_gap',
  'refused', 'not_a_streamer', 'refused_maybe_sent', 'send_failed', 'paused', 'switched_off',
  'account_not_open', 'maybe_sent'
));
--> statement-breakpoint
-- A creator has one nudge waiting at a time: a second would find the first in its way, and go out
-- days later about something long past.
CREATE UNIQUE INDEX messages_one_waiting_nudge ON messages (creator_id)
  WHERE kind = 'nudge' AND sent_at IS NULL AND cancelled_at IS NULL;
