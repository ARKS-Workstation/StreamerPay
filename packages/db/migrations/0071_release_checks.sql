-- Checking stored builds (plan 8.4, AT-34; docs/db.md "The game API"). A worker reads the file of a
-- new release once and compares its SHA-256 with the manifest. `hash_verified_at` (0011) is set only
-- when they are the same, and nothing is published without it. These columns say how it goes for a
-- release that is not verified.
ALTER TABLE releases
  -- The last sign of life of a check: when a worker took the release, and again while it reads.
  ADD COLUMN hash_checking_at timestamptz,
  -- Why the last check failed: there was no file, or it is not the one the manifest names.
  ADD COLUMN hash_failure text CHECK (hash_failure IN ('missing', 'different')),
  ADD COLUMN hash_failed_at timestamptz,
  ADD CONSTRAINT releases_hash_failure CHECK ((hash_failure IS NULL) = (hash_failed_at IS NULL)),
  ADD CONSTRAINT releases_hash_verdict CHECK (hash_failure IS NULL OR hash_verified_at IS NULL);
--> statement-breakpoint
CREATE INDEX releases_unverified ON releases (created_at) WHERE hash_verified_at IS NULL;
