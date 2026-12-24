-- Streamer-safe mode turns itself on when we see a streamer go live, and stays on until they turn
-- it off (design 8.1). `live_status` has several writers: Twitch's notices, the poll that catches
-- what those missed, the YouTube check. So the change of status itself turns the mode on, in the
-- writer's own transaction, whether or not the dashboard is open.
--
-- Only the start of being seen counts, on either platform. What we hear later about a stream we
-- know of does not overrule a streamer who turned the mode off during it.
CREATE FUNCTION streamer_safe_when_live() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT (NEW.is_live OR coalesce(NEW.maybe_live_until > now(), false)) THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND (OLD.is_live OR coalesce(OLD.maybe_live_until > now(), false)) THEN
    RETURN NULL;
  END IF;
  IF EXISTS (
    SELECT 1 FROM live_status other
    WHERE other.creator_id = NEW.creator_id AND other.platform <> NEW.platform
      AND (other.is_live OR other.maybe_live_until > now())
  ) THEN
    RETURN NULL;
  END IF;
  INSERT INTO dashboard_settings (creator_id, streamer_safe) VALUES (NEW.creator_id, true)
  ON CONFLICT (creator_id) DO UPDATE SET streamer_safe = true, updated_at = now()
    WHERE dashboard_settings.streamer_safe_auto AND NOT dashboard_settings.streamer_safe;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER live_status_streamer_safe AFTER INSERT OR UPDATE ON live_status
  FOR EACH ROW EXECUTE FUNCTION streamer_safe_when_live();
