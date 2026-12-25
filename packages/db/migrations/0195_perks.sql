-- The perks of a proven seller (plan 9.11, P16, T45; Creator Terms 22.3). Nobody gets one they did
-- not ask for, and whoever asked gets it only while they are one (`perks.ts`).
ALTER TABLE dashboard_settings
  -- Builds from the `early` channel, with their creator copy.
  ADD COLUMN early_builds boolean NOT NULL DEFAULT false,
  -- Their channel on a game's page, while they are live with that game.
  ADD COLUMN live_now boolean NOT NULL DEFAULT false;
--> statement-breakpoint
-- A streamer becomes a proven seller once, whichever of two sales clears first.
CREATE UNIQUE INDEX funnel_events_proven_seller ON funnel_events (subject_id)
  WHERE event = 'creator.proven_seller';
--> statement-breakpoint
-- Every view of a game's page asks who shows that game now.
CREATE INDEX streams_showing ON streams (game_id) WHERE ended_at IS NULL;
