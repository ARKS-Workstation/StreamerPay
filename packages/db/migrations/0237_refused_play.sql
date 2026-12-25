-- What a device told us of its play and we could not count (plan 6.6, 8.5; docs/db.md "Playtime"): the
-- full minutes outside its licence, outside the session's own times, or at a time that the same install
-- had claimed already. They count for nothing. But whoever says "I hardly played it" after such a
-- message is answered by a person, and not by the refund rules alone. What lies ahead of our clock is
-- kept in `claimed_ahead` (0075).
ALTER TABLE play_sessions
  ADD COLUMN refused_minutes integer NOT NULL DEFAULT 0
    CHECK (refused_minutes BETWEEN 0 AND 10000000);
--> statement-breakpoint
GRANT UPDATE (refused_minutes) ON play_sessions TO sp_app;
--> statement-breakpoint

-- As in 0075, and what was refused only grows too.
CREATE OR REPLACE FUNCTION play_sessions_grow() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT (NEW.covered @> OLD.covered) OR NOT (NEW.claimed_ahead @> OLD.claimed_ahead)
     OR NEW.refused_minutes < OLD.refused_minutes OR NEW.last_seq < OLD.last_seq
     OR (OLD.ended_at IS NOT NULL AND NEW.ended_at IS DISTINCT FROM OLD.ended_at)
     OR (NEW.session_id, NEW.entitlement_id, NEW.install_id, NEW.version, NEW.platform, NEW.started_at, NEW.created_at)
        IS DISTINCT FROM
        (OLD.session_id, OLD.entitlement_id, OLD.install_id, OLD.version, OLD.platform, OLD.started_at, OLD.created_at) THEN
    RAISE EXCEPTION 'a play session only gains minutes, and ends once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
