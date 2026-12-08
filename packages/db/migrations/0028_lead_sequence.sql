-- M1a.18: the pre-engagement sequence (plan 11.2, T31, PROPOSED P21).
--
-- A lead is sent in a wave: E1 on the wave's day 0, E2 four days after E1. E3 is never sent by date;
-- it waits for the first playtest or the launch (M3a.25, LG.4). The sequence stops for good at
-- engagement, sign-up, unsubscribe, bounce, complaint or "not a streamer".
CREATE TABLE lead_waves (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  -- Day 0: E1 goes from this moment.
  starts_at timestamptz NOT NULL,
  -- The founder who scheduled it; null for one a developer scheduled with a script (11.1).
  created_by uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
REVOKE DELETE ON lead_waves FROM sp_app;
--> statement-breakpoint
ALTER TABLE leads ADD COLUMN wave_id uuid REFERENCES lead_waves (id);
--> statement-breakpoint
CREATE INDEX leads_wave ON leads (wave_id) WHERE wave_id IS NOT NULL;
--> statement-breakpoint
GRANT UPDATE (wave_id) ON leads TO sp_app;
--> statement-breakpoint
-- E2 counts from E1, so a lead keeps its wave once its sequence has begun.
CREATE FUNCTION leads_wave_fixed() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.wave_id IS DISTINCT FROM OLD.wave_id
     AND EXISTS (SELECT 1 FROM messages WHERE lead_id = OLD.id AND kind = 'sequence') THEN
    RAISE EXCEPTION 'a lead keeps its wave once its sequence has begun' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER leads_wave_fixed BEFORE UPDATE OF wave_id ON leads
  FOR EACH ROW EXECUTE FUNCTION leads_wave_fixed();
--> statement-breakpoint
-- "Not a streamer" ends a sequence like the streamer's own action does, and says so. Two outcomes
-- of the send job are told apart from a plain refusal, because the email may have reached Resend:
-- 'refused_maybe_sent', refused on a later try after an earlier try may have been accepted, and
-- 'send_failed', given up after every retry failed for a reason a retry could have fixed.
ALTER TABLE messages DROP CONSTRAINT messages_cancel_reason_check;
--> statement-breakpoint
ALTER TABLE messages ADD CONSTRAINT messages_cancel_reason_check CHECK (cancel_reason IN (
  'streamer_action', 'unsubscribed', 'opted_out', 'bounce', 'complaint', 'manual', 'nudge_gap',
  'refused', 'not_a_streamer', 'refused_maybe_sent', 'send_failed'
));
--> statement-breakpoint
-- A step refused on its first try (an unknown or broken template, a message Resend or the mailer
-- refused) was never received, so it does not count as the lead's email for that step: the step
-- may be tried again. A step that may have reached Resend ('refused_maybe_sent', 'send_failed')
-- counts as received and is never sent again. T31 still holds: at most one email per step that is sent or on its way, and
-- steps 1 to 3 only. Refused rows are a record and never change (messages_sent_fixed).
ALTER TABLE messages DROP CONSTRAINT messages_lead_id_sequence_step_key;
--> statement-breakpoint
CREATE UNIQUE INDEX messages_lead_id_sequence_step_key ON messages (lead_id, sequence_step)
  WHERE cancel_reason IS DISTINCT FROM 'refused';
--> statement-breakpoint
-- Approved variants take turns (P25), counted per variant on every run of the sequence job.
CREATE INDEX messages_variant ON messages (variant_id, created_at) WHERE variant_id IS NOT NULL;
--> statement-breakpoint
-- The sequence job's look at how a step's template last fared (sent or refused).
CREATE INDEX messages_template ON messages (template_id);
--> statement-breakpoint
-- Why a lead's sequence has stopped, or null while it runs (11.2). One answer for the job that
-- starts each step and the job that sends it. It reads the facts, not only the lead's status, so
-- a stop is seen however it was recorded:
--   the lead's status (set by an unsubscribe, a bounce, a complaint, a reply or a sign-up);
--   a suppression of its address (unsubscribe, bounce, complaint or a founder's stop);
--   a streamer account for it: linked to the lead, or a creator signed up with the same address;
--   `lead.engaged`: a human reply or a completed sign-in (11.7).
CREATE FUNCTION lead_sequence_stop(lead uuid) RETURNS text
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN l.status NOT IN ('imported', 'in_sequence') THEN l.status
    WHEN s.reason = 'unsubscribe' THEN 'unsubscribed'
    WHEN s.reason = 'bounce' THEN 'bounced'
    WHEN s.reason = 'complaint' THEN 'complained'
    WHEN s.reason IS NOT NULL THEN 'suppressed'
    WHEN l.creator_id IS NOT NULL THEN 'signed_up'
    WHEN EXISTS (
      SELECT 1 FROM users u JOIN creators c ON c.user_id = u.id
      WHERE u.email_normalized = l.email_normalized
    ) THEN 'signed_up'
    WHEN EXISTS (
      SELECT 1 FROM funnel_events f WHERE f.subject_id = l.id AND f.event = 'lead.engaged'
    ) THEN 'engaged'
  END
  FROM leads l
  LEFT JOIN suppressions s ON s.email_normalized = l.email_normalized
  WHERE l.id = lead
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION lead_sequence_stop(uuid) TO sp_app;
