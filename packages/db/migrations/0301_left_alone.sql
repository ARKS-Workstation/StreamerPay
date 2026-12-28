-- Last review: a live or announced video on YouTube that only their playing spoke for (plan 10.2), and under
-- which a look at its links found nothing of ours. While it is on, the look every few minutes leaves it alone
-- from then on, and puts nothing of it on record again (10.6). It goes with the row.
ALTER TABLE youtube_broadcasts ADD COLUMN left_alone_at timestamptz;
--> statement-breakpoint
GRANT UPDATE (left_alone_at) ON youtube_broadcasts TO sp_app;
