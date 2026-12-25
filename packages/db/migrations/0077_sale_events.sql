-- The in-game badge and the alerts of the overlay (plan 9.6, 9.7, T38, T61; docs/db.md "The badge").

-- What a streamer set about their badge (design 8.4, 7.2). No row means the defaults.
CREATE TABLE badge_settings (
  creator_id uuid PRIMARY KEY REFERENCES creators (id),
  enabled boolean NOT NULL DEFAULT true,
  -- Until they pick a corner, each game uses its own.
  corner text CHECK (corner IN ('top_left', 'top_right', 'bottom_left', 'bottom_right')),
  size text NOT NULL DEFAULT 'M' CHECK (size IN ('S', 'M', 'L')),
  -- Of the panel, in percent. Below 80 the text on it is hard to read (design Appendix B 2).
  opacity smallint NOT NULL DEFAULT 90 CHECK (opacity BETWEEN 80 AND 100),
  -- The border flashes when a sale comes in (P15).
  sale_flash boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
REVOKE DELETE ON badge_settings FROM sp_app;
--> statement-breakpoint

-- All that a stream may learn of a sale: that there was one, for which game, and when. The overlay
-- and the badge both read it. It has no column for a price, a country, a buyer, an order or an
-- amount, and never gets one (AT-37).
CREATE TABLE sale_events (
  creator_id uuid NOT NULL REFERENCES creators (id),
  -- 1, 2, 3 and so on for each streamer, which is how far a reader has read.
  number integer NOT NULL,
  game_id uuid NOT NULL REFERENCES games (id),
  -- notify_signup: somebody wants to hear of the launch. The overlay can show it until then (P15).
  kind text NOT NULL CHECK (kind IN ('sale', 'notify_signup')),
  -- The streamer sent it from the dashboard, to see what it looks like.
  is_test boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (creator_id, number)
);
--> statement-breakpoint
REVOKE INSERT, UPDATE, DELETE ON sale_events FROM sp_app;
--> statement-breakpoint
GRANT INSERT (creator_id, game_id, kind, is_test, created_at) ON sale_events TO sp_app;
--> statement-breakpoint

-- Numbers a streamer's events in the order in which they are committed: whoever writes the next one
-- waits for the one before. So a reader who has seen a number has seen all below it, and never
-- passes over an event that was still being written.
CREATE FUNCTION sale_events_number() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('sale_events:' || NEW.creator_id::text, 0));
  SELECT coalesce(max(number), 0) + 1 INTO NEW.number
  FROM sale_events WHERE creator_id = NEW.creator_id;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER sale_events_number BEFORE INSERT ON sale_events
  FOR EACH ROW EXECUTE FUNCTION sale_events_number();
