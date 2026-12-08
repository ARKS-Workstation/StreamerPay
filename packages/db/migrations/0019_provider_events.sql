-- Inbound webhook events from Resend, and later Twitch and YouTube (plan 3.3): each stored once,
-- by its provider and the provider's message ID, before any work is done; a queued worker job
-- does the work and marks it processed. Only events we act on are stored (for Resend, bounces and
-- complaints), and processed ones are deleted after 90 days, because they hold email addresses.
CREATE TABLE provider_events (
  provider text NOT NULL CHECK (provider IN ('resend', 'twitch', 'youtube')),
  event_id text NOT NULL CHECK (event_id ~ '^[A-Za-z0-9_.:-]+$' AND char_length(event_id) <= 128),
  type text NOT NULL CHECK (type ~ '^[a-z0-9_.]+$' AND char_length(type) <= 64),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  PRIMARY KEY (provider, event_id)
);
--> statement-breakpoint
CREATE INDEX provider_events_unprocessed ON provider_events (received_at) WHERE processed_at IS NULL;
--> statement-breakpoint
REVOKE UPDATE ON provider_events FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (processed_at) ON provider_events TO sp_app;
--> statement-breakpoint
-- A processed event stays processed.
CREATE FUNCTION provider_events_processed_final() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.processed_at IS NOT NULL AND NEW.processed_at IS DISTINCT FROM OLD.processed_at THEN
    RAISE EXCEPTION 'a processed event stays processed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER provider_events_processed_final BEFORE UPDATE ON provider_events
  FOR EACH ROW EXECUTE FUNCTION provider_events_processed_final();
--> statement-breakpoint

-- A suppression is never lifted (0010), but an unsubscribe can become a bounce, a complaint or a
-- founder's block: those stop receipts too, which an unsubscribe alone does not.
GRANT UPDATE (reason, source) ON suppressions TO sp_app;
--> statement-breakpoint
CREATE FUNCTION suppressions_only_stricter() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT (OLD.reason = 'unsubscribe' AND NEW.reason IN ('bounce', 'complaint', 'manual'))
      OR NEW.email_normalized <> OLD.email_normalized THEN
    RAISE EXCEPTION 'a suppression only moves from unsubscribe to a stricter reason'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER suppressions_only_stricter BEFORE UPDATE ON suppressions
  FOR EACH ROW EXECUTE FUNCTION suppressions_only_stricter();
