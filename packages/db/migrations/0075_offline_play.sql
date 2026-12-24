-- Play without a connection (plan 8.5, AT-29, AT-30; docs/db.md "Playtime"). A game sends the times
-- it was played once it is online again. A device whose clock runs ahead claims minutes that have
-- not come yet. They do not count, and must not when the same batch is sent again later, so the
-- session keeps them here.
ALTER TABLE play_sessions
  ADD COLUMN claimed_ahead int4multirange NOT NULL DEFAULT '{}'
    CHECK (isempty(claimed_ahead) OR (NOT lower_inf(claimed_ahead) AND NOT upper_inf(claimed_ahead)
      AND lower(claimed_ahead) >= 28900000 AND upper(claimed_ahead) <= 2100000000));
--> statement-breakpoint
GRANT UPDATE (claimed_ahead) ON play_sessions TO sp_app;
--> statement-breakpoint

-- As in 0011, and what was claimed ahead only grows too.
CREATE OR REPLACE FUNCTION play_sessions_grow() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT (NEW.covered @> OLD.covered) OR NOT (NEW.claimed_ahead @> OLD.claimed_ahead)
     OR NEW.last_seq < OLD.last_seq
     OR (OLD.ended_at IS NOT NULL AND NEW.ended_at IS DISTINCT FROM OLD.ended_at)
     OR (NEW.session_id, NEW.entitlement_id, NEW.install_id, NEW.version, NEW.platform, NEW.started_at, NEW.created_at)
        IS DISTINCT FROM
        (OLD.session_id, OLD.entitlement_id, OLD.install_id, OLD.version, OLD.platform, OLD.started_at, OLD.created_at) THEN
    RAISE EXCEPTION 'a play session only gains minutes, and ends once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
