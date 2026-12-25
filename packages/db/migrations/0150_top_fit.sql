-- M4.15: which creators are offered a call with a founder (plan 9.1, T35, P35). Our Privacy Policy
-- (7.1) and the Creator Terms (25.1) name these figures.

-- How many follow a channel on Twitch, or are subscribed to it on YouTube, and when its platform said so.
-- A channel on YouTube can keep that to itself.
ALTER TABLE channels
  ADD COLUMN followers integer CHECK (followers >= 0),
  ADD COLUMN followers_at timestamptz,
  ADD CONSTRAINT channels_followers_told CHECK (followers IS NULL OR followers_at IS NOT NULL);
--> statement-breakpoint

-- How many were watching a stream of ours each time we looked: all of them together, and the looks.
ALTER TABLE streams
  ADD COLUMN viewers_seen bigint NOT NULL DEFAULT 0 CHECK (viewers_seen >= 0),
  ADD COLUMN viewer_looks integer NOT NULL DEFAULT 0 CHECK (viewer_looks >= 0),
  ADD CONSTRAINT streams_viewers_seen CHECK (viewer_looks > 0 OR viewers_seen = 0);
--> statement-breakpoint

-- Off once they have closed the offer: it does not come back.
ALTER TABLE dashboard_settings ADD COLUMN call_offer boolean NOT NULL DEFAULT true;
