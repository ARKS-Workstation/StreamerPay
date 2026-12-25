-- The stream overlay (plan 9.7, T39; design 8.3; docs/db.md "The overlay").

-- Which key its secret comes from (`overlayToken` in @sp/domain): with it the dashboard can show the
-- streamer their address again.
ALTER TABLE overlay_tokens ADD COLUMN key_version smallint NOT NULL CHECK (key_version > 0);
--> statement-breakpoint
-- An address is made and ended, never changed.
REVOKE UPDATE ON overlay_tokens FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (revoked_at) ON overlay_tokens TO sp_app;
--> statement-breakpoint

-- What a streamer set about their overlay. No row means the defaults.
CREATE TABLE overlay_settings (
  creator_id uuid PRIMARY KEY REFERENCES creators (id),
  -- Where the alert and the counter stand: never both in the same place.
  alert_at text NOT NULL DEFAULT 'top_center' CHECK (
    alert_at IN ('top_left', 'top_center', 'top_right', 'bottom_left', 'bottom_right')
  ),
  counter_at text NOT NULL DEFAULT 'top_right' CHECK (
    counter_at IN ('top_left', 'top_center', 'top_right', 'bottom_left', 'bottom_right')
  ),
  -- What the counter counts. Until they choose, launch sign-ups while no game is sold, and then the
  -- sales of this stream.
  counter text CHECK (counter IN ('stream', 'today', 'all_time', 'signups', 'off')),
  -- Alerts fade in and out, and nothing travels.
  calm boolean NOT NULL DEFAULT false,
  -- When they pressed "Reset": "this stream" counts from there, if it began before.
  counted_from timestamptz,
  -- Goes up with every change, which tells an overlay that is open to read its settings again.
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (alert_at <> counter_at)
);
--> statement-breakpoint

-- The time zone that a streamer's browser named last: the overlay's "today" is theirs (design 4.3).
-- The check calls the database's own list of zones and fails for a name that is not on it.
ALTER TABLE dashboard_settings ADD COLUMN time_zone text CHECK (
  time_zone IS NULL OR timezone(time_zone, timestamptz '2000-01-01T00:00:00Z') IS NOT NULL
);
--> statement-breakpoint

-- What the counter counts, by streamer and time.
CREATE INDEX sale_events_sales ON sale_events (creator_id, created_at)
  WHERE kind = 'sale' AND NOT is_test;
