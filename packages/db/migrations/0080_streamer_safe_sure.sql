-- Streamer-safe mode (0044) let a guess weigh as much as a stream. A YouTube notice makes a
-- streamer maybe live for some hours, though most are about an ordinary video. One who turned the
-- mode off then, and went live within those hours, streamed with their private figures showing.
--
-- A stream we are sure of now turns the mode on, unless they are live on the other platform
-- already: that is one stream, in two places. What a guess or a stream keeps quiet is a new guess.
CREATE OR REPLACE FUNCTION streamer_safe_when_live() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.is_live THEN
    IF (TG_OP = 'UPDATE' AND OLD.is_live) OR EXISTS (
      SELECT 1 FROM live_status other
      WHERE other.creator_id = NEW.creator_id AND other.platform <> NEW.platform
        AND other.is_live
    ) THEN
      RETURN NULL;
    END IF;
  ELSIF NEW.maybe_live_until > now() THEN
    IF (TG_OP = 'UPDATE' AND (OLD.is_live OR OLD.maybe_live_until > now())) OR EXISTS (
      SELECT 1 FROM live_status other
      WHERE other.creator_id = NEW.creator_id AND other.platform <> NEW.platform
        AND (other.is_live OR other.maybe_live_until > now())
    ) THEN
      RETURN NULL;
    END IF;
  ELSE
    RETURN NULL;
  END IF;
  INSERT INTO dashboard_settings (creator_id, streamer_safe) VALUES (NEW.creator_id, true)
  ON CONFLICT (creator_id) DO UPDATE SET streamer_safe = true, updated_at = now()
    WHERE dashboard_settings.streamer_safe_auto AND NOT dashboard_settings.streamer_safe;
  RETURN NULL;
END
$$;
