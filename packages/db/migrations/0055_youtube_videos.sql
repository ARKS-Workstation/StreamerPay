-- YouTube videos (plan 10.2, 10.6, T43): the videos of our streamers that are about our games.

-- The channel a video is on: one streamer can have two.
ALTER TABLE videos
  ADD COLUMN platform_channel_id text NOT NULL
    CHECK (platform_channel_id ~ '^UC[A-Za-z0-9_-]{22}$');
--> statement-breakpoint
CREATE INDEX videos_channel ON videos (platform_channel_id);
--> statement-breakpoint
-- Which video a row is about, and on whose channel, never changes. Whose the channel is may.
REVOKE UPDATE ON videos FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (creator_id, game_id, title, published_at, duration_seconds, is_short, evidence,
  link_status, refreshed_at) ON videos TO sp_app;
