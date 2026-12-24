-- The YouTube channel check (plan 9.1, T35): a creator who signed in with Google pastes their
-- channel's link, and a short code in the channel's description proves it is theirs. One check is
-- open per creator; pasting another link replaces it, and proving the channel deletes it. The code
-- is public once pasted, so it is stored as it is. What YouTube told us of the channel is kept no
-- longer than the check is open (7 days; 10.2 allows about 30).
CREATE TABLE channel_checks (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  creator_id uuid NOT NULL UNIQUE REFERENCES creators (id),
  platform_channel_id text NOT NULL CHECK (platform_channel_id ~ '^UC[A-Za-z0-9_-]{22}$'),
  -- The channel's handle, or its title when it has none: the creator's code is made from it.
  name text NOT NULL CHECK (name <> ''),
  display_name text NOT NULL,
  avatar_url text CHECK (avatar_url ~ '^https?://'),
  code text NOT NULL CHECK (code ~ '^SP-[ABCDEFGHJKMNPQRSTVWXYZ2-9]{4}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > created_at),
  -- Two people checking one channel never hold the same code, so one's paste proves nothing for
  -- the other.
  UNIQUE (platform_channel_id, code)
);
--> statement-breakpoint
CREATE INDEX channel_checks_expiry ON channel_checks (expires_at);
--> statement-breakpoint

-- Where the platform keeps the channel's picture (public). Shown through our own address, never
-- hotlinked, so a visitor's browser does not call the platform.
ALTER TABLE channels ADD COLUMN avatar_url text CHECK (avatar_url ~ '^https?://');
