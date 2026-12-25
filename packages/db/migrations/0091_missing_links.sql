-- Links that are missing (M1b.33, plan 10.4): since when a stream's or a video's `link_status` says
-- what it does. A missing one has its card on the dashboard for two weeks from then.
ALTER TABLE streams ADD COLUMN link_status_at timestamptz;
--> statement-breakpoint
ALTER TABLE videos ADD COLUMN link_status_at timestamptz;
--> statement-breakpoint
GRANT UPDATE (link_status_at) ON videos TO sp_app;
