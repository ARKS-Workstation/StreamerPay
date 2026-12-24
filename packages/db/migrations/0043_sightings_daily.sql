-- Where a streamer opens their dashboard (plan 13): one row a day for each of their browsers and
-- networks. The checks that read it look back 30 days, so the clicks in between say nothing more.
CREATE UNIQUE INDEX account_sightings_daily
  ON account_sightings (user_id, kind, value_hash, (CAST(seen_at AT TIME ZONE 'UTC' AS date)));
--> statement-breakpoint
-- What was seen stays as it was, until it is deleted after 90 days (M1b.47).
REVOKE UPDATE, DELETE ON account_sightings FROM sp_app;
