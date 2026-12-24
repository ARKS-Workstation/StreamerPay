-- What stays of the visits once they are deleted, 90 days after they were made (plan 10.6, P20):
-- how many there were for each code, tag, game and day, and nothing of who made them.
CREATE TABLE visit_totals (
  code_id uuid NOT NULL REFERENCES creator_codes (id),
  tracking_tag text CHECK (tracking_tag ~ '^[A-Za-z0-9_-]{1,64}$'),
  game_id uuid REFERENCES games (id),
  -- In UTC.
  day date NOT NULL,
  visits integer NOT NULL CHECK (visits >= 1),
  CONSTRAINT visit_totals_key UNIQUE NULLS NOT DISTINCT (code_id, tracking_tag, game_id, day)
);
--> statement-breakpoint
-- The application adds to a total and never drops one. After an account is closed they go in time
-- (policy 20.6, M1b.47).
REVOKE UPDATE, DELETE ON visit_totals FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (visits) ON visit_totals TO sp_app;
--> statement-breakpoint
CREATE INDEX visits_occurred ON visits (occurred_at);
--> statement-breakpoint

-- Every visit there has been, by code, tag, game and day, whether it is still in the log or only
-- counted: what shows how many visits there were reads this, and never `visits` alone.
CREATE VIEW visit_counts WITH (security_invoker = true) AS
  SELECT code_id, tracking_tag, game_id, day, visits::bigint AS visits FROM visit_totals
  UNION ALL
  SELECT code_id, tracking_tag, game_id, (occurred_at AT TIME ZONE 'UTC')::date, count(*)
  FROM visits
  GROUP BY code_id, tracking_tag, game_id, (occurred_at AT TIME ZONE 'UTC')::date;
--> statement-breakpoint
REVOKE INSERT, UPDATE, DELETE ON visit_counts FROM sp_app;
