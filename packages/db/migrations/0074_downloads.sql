-- The download log (plan 6.5, 6.7; docs/db.md "Downloads"): one row for each link to a build that a
-- licence was given, in the game or on the website. It counts for the limit on downloads, for what
-- they cost, and as evidence in a dispute. Which game, version and size it was, the release says.
CREATE TABLE downloads (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  entitlement_id uuid NOT NULL REFERENCES entitlements (id),
  release_id uuid NOT NULL REFERENCES releases (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX downloads_entitlement ON downloads (entitlement_id, created_at);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON downloads FROM sp_app;
