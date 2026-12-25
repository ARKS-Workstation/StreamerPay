-- Dashboard content (M1b.41): when we deleted a streamer's YouTube channel because YouTube had not
-- told us of it for 28 days (M1b.23, plan 10.2). Their dashboard says so, until they prove a channel
-- again. Nothing of the channel itself is kept.
ALTER TABLE creators ADD COLUMN youtube_dropped_at timestamptz;
--> statement-breakpoint
GRANT UPDATE (youtube_dropped_at) ON creators TO sp_app;
