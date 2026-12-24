-- Live on YouTube, the daily look at the uploads, and the quota (plan 10.2, 10.6, 3.8).

-- The streams and premieres that are on or announced: which video to look at again, and when, until
-- it is over. Of one that is not about our games this is all that is kept, and only until then.
CREATE TABLE youtube_broadcasts (
  platform_video_id text PRIMARY KEY CHECK (platform_video_id ~ '^[A-Za-z0-9_-]{6,32}$'),
  channel_id text NOT NULL REFERENCES websub_subscriptions (channel_id) ON DELETE CASCADE,
  -- When it began; null while it is only announced.
  started_at timestamptz,
  -- When YouTube last showed it, and when it first did not, since then.
  checked_at timestamptz NOT NULL,
  missed_at timestamptz,
  next_check_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX youtube_broadcasts_channel ON youtube_broadcasts (channel_id);
--> statement-breakpoint
CREATE INDEX youtube_broadcasts_due ON youtube_broadcasts (next_check_at);
--> statement-breakpoint
REVOKE UPDATE ON youtube_broadcasts FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (started_at, checked_at, missed_at, next_check_at) ON youtube_broadcasts TO sp_app;
--> statement-breakpoint

-- When the latest uploads of each channel were last looked through, for what no notice told us of,
-- and when that is due again.
ALTER TABLE websub_subscriptions
  ADD COLUMN polled_at timestamptz,
  ADD COLUMN next_poll_at timestamptz NOT NULL DEFAULT now();
--> statement-breakpoint
CREATE INDEX websub_subscriptions_poll ON websub_subscriptions (next_poll_at) WHERE wanted;
--> statement-breakpoint
GRANT UPDATE (polled_at, next_poll_at) ON websub_subscriptions TO sp_app;
--> statement-breakpoint

-- What we have used of YouTube's quota on each of its days, which begin at midnight in California.
CREATE TABLE youtube_quota (
  day date PRIMARY KEY,
  units integer NOT NULL CHECK (units >= 0),
  -- When YouTube last answered that the day's quota was used up.
  refused_at timestamptz
);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON youtube_quota FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (units, refused_at) ON youtube_quota TO sp_app;
