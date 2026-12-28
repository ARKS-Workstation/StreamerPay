-- M4 review: which recap email has the text for a missing link (plan 10.4, step 4). Each goes with one
-- recap, and not with every recap for as long as its card is up.
ALTER TABLE streams ADD COLUMN link_recap_id uuid REFERENCES messages (id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE videos ADD COLUMN link_recap_id uuid REFERENCES messages (id) ON DELETE SET NULL;
--> statement-breakpoint
GRANT UPDATE (link_recap_id) ON videos TO sp_app;
--> statement-breakpoint
CREATE INDEX streams_link_recap ON streams (link_recap_id) WHERE link_recap_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX videos_link_recap ON videos (link_recap_id) WHERE link_recap_id IS NOT NULL;
