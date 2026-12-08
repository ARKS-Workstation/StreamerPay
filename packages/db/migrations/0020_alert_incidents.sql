-- Founder alerts (M0.28, plan 3.8). One row per incident: a condition from when it is first seen
-- until it clears. Only one incident per key is open at a time, so a condition that lasts alerts
-- once; founders are notified once per incident (retried until it is delivered).
CREATE TABLE alert_incidents (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  -- What is wrong: 'job_failed:<queue>', 'queue_stalled:<queue>', 'events_unprocessed:<source>',
  -- 'db_connections', and the keys later tasks add.
  key text NOT NULL CHECK (key ~ '^[a-z0-9_]+(:[a-z0-9_.:-]+)?$' AND char_length(key) <= 200),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  detail jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(detail) = 'object'),
  opened_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  notified_at timestamptz,
  cleared_at timestamptz,
  CHECK (last_seen_at >= opened_at),
  CHECK (cleared_at IS NULL OR cleared_at >= opened_at)
);
--> statement-breakpoint
CREATE UNIQUE INDEX alert_incidents_open ON alert_incidents (key) WHERE cleared_at IS NULL;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON alert_incidents FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (detail, last_seen_at, notified_at, cleared_at) ON alert_incidents TO sp_app;
--> statement-breakpoint
-- An incident, once notified or cleared, stays so; a cleared one no longer changes.
CREATE FUNCTION alert_incidents_forward() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.cleared_at IS NOT NULL THEN
    RAISE EXCEPTION 'a cleared incident does not change' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.notified_at IS NOT NULL AND NEW.notified_at IS DISTINCT FROM OLD.notified_at THEN
    RAISE EXCEPTION 'an incident is notified once' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER alert_incidents_forward BEFORE UPDATE ON alert_incidents
  FOR EACH ROW EXECUTE FUNCTION alert_incidents_forward();
