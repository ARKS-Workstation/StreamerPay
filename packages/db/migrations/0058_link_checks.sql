-- The links under our videos (plan 10.2, 10.4, 10.5): when each description is looked at, and what
-- became of it. No link is kept, only whether one works.
ALTER TABLE videos
  -- The next look at its description. A new video and an edited one are due at once.
  ADD COLUMN links_due_at timestamptz NOT NULL DEFAULT now(),
  -- Looks in a row, since the last edit, that found no link that works.
  ADD COLUMN links_looks smallint NOT NULL DEFAULT 0 CHECK (links_looks >= 0),
  -- For a Short, whose links cannot be pressed: whether its title or description gives the code.
  ADD COLUMN code_in_text boolean;
--> statement-breakpoint
-- A Short never leads to a message about a missing link (10.5): it cannot even be marked as one
-- that misses its link.
ALTER TABLE videos ADD CONSTRAINT videos_short_links CHECK (
  CASE WHEN is_short THEN link_status = 'unknown' ELSE code_in_text IS NULL END
);
--> statement-breakpoint
CREATE INDEX videos_links_due ON videos (links_due_at);
--> statement-breakpoint
GRANT UPDATE (links_due_at, links_looks, code_in_text) ON videos TO sp_app;
