-- People, creators, channels and codes (plan 4.1 People, 4.2; T8, P13).

-- Time-ordered UUIDv7 (RFC 9562) for primary keys, so IDs created in SQL sort like the ones the
-- services create with @sp/domain uuidv7(). PostgreSQL 16 has no built-in uuidv7().
CREATE FUNCTION uuidv7() RETURNS uuid
LANGUAGE sql VOLATILE PARALLEL SAFE
AS $$
  SELECT encode(
    set_bit(
      set_bit(
        overlay(
          uuid_send(gen_random_uuid())
          PLACING substring(int8send((extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
          FROM 1 FOR 6
        ),
        52, 1
      ),
      53, 1
    ),
    'hex'
  )::uuid
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION uuidv7() TO sp_app, sp_definer;
--> statement-breakpoint

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  -- Stored trimmed and lowercased; email_normalized folds plus-tags and Gmail dots (@sp/domain).
  email text NOT NULL CHECK (email = lower(email) AND email = btrim(email) AND position('@' IN email) > 1),
  email_normalized text NOT NULL CHECK (email_normalized = lower(email_normalized)),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
--> statement-breakpoint
-- One live account per person; a deleted account frees its address.
CREATE UNIQUE INDEX users_email_normalized_live ON users (email_normalized) WHERE deleted_at IS NULL;
--> statement-breakpoint

-- Cookie sessions (built in M0.24a). Only a hash of the session token is stored.
CREATE TABLE sessions (
  token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  user_id uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  idle_expires_at timestamptz NOT NULL,
  absolute_expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  rotated_from text,
  CHECK (idle_expires_at <= absolute_expires_at)
);
--> statement-breakpoint
CREATE INDEX sessions_user ON sessions (user_id);
--> statement-breakpoint

-- Sign-in identities. No OAuth access or refresh tokens are ever stored (plan 10.6).
CREATE TABLE oauth_identities (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id uuid NOT NULL REFERENCES users (id),
  provider text NOT NULL CHECK (provider IN ('twitch', 'google')),
  provider_subject text NOT NULL CHECK (provider_subject <> ''),
  scopes text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_subject)
);
--> statement-breakpoint
CREATE INDEX oauth_identities_user ON oauth_identities (user_id);
--> statement-breakpoint

-- Which version of which document a person accepted. A record, so never changed or removed.
CREATE TABLE terms_acceptances (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id uuid NOT NULL REFERENCES users (id),
  document text NOT NULL CHECK (document IN ('creator', 'buyer', 'privacy', 'eula')),
  version text NOT NULL CHECK (version <> ''),
  accepted_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, document, version)
);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON terms_acceptances FROM sp_app;
--> statement-breakpoint

CREATE TABLE creators (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id uuid NOT NULL UNIQUE REFERENCES users (id),
  -- URL form for /c/<handle>.
  handle text NOT NULL UNIQUE CHECK (handle ~ '^[a-z0-9_]{3,20}$'),
  tier text NOT NULL DEFAULT 'limited' CHECK (tier IN ('full', 'limited')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'suspended', 'closed')),
  invite_unlocked_at timestamptz,
  activated_at timestamptz,
  paused_until timestamptz,
  first_payout_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint

CREATE TABLE channels (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  creator_id uuid NOT NULL REFERENCES creators (id),
  platform text NOT NULL CHECK (platform IN ('twitch', 'youtube')),
  platform_channel_id text NOT NULL CHECK (platform_channel_id <> ''),
  display_name text,
  verified_via text NOT NULL CHECK (verified_via IN ('oauth', 'description_code')),
  verified_at timestamptz NOT NULL DEFAULT now(),
  refreshed_at timestamptz,
  -- One channel belongs to one creator.
  UNIQUE (platform, platform_channel_id)
);
--> statement-breakpoint
CREATE INDEX channels_creator ON channels (creator_id);
--> statement-breakpoint

-- Codes never expire and are never deleted, so a link in an old video always works (T8).
CREATE TABLE creator_codes (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  -- Capitals, digits and underscore, 3-20 characters (P13). Stored in capitals by a trigger.
  code text NOT NULL CHECK (code ~ '^[A-Z0-9_]{3,20}$'),
  creator_id uuid NOT NULL REFERENCES creators (id),
  is_primary boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- Case-insensitive uniqueness: "maya" and "MAYA" are the same code.
CREATE UNIQUE INDEX creator_codes_code_ci ON creator_codes (lower(code));
--> statement-breakpoint
-- At most one primary code per creator.
CREATE UNIQUE INDEX creator_codes_one_primary ON creator_codes (creator_id) WHERE is_primary;
--> statement-breakpoint
CREATE INDEX creator_codes_creator ON creator_codes (creator_id);
--> statement-breakpoint

CREATE FUNCTION creator_codes_store_in_capitals() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.code := upper(NEW.code);
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER creator_codes_capitals
  BEFORE INSERT OR UPDATE OF code ON creator_codes
  FOR EACH ROW EXECUTE FUNCTION creator_codes_store_in_capitals();
--> statement-breakpoint

CREATE FUNCTION creator_codes_never_deleted() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'creator codes never expire and cannot be deleted'
    USING ERRCODE = 'restrict_violation';
END
$$;
--> statement-breakpoint
CREATE TRIGGER creator_codes_no_delete
  BEFORE DELETE ON creator_codes
  FOR EACH ROW EXECUTE FUNCTION creator_codes_never_deleted();
--> statement-breakpoint
CREATE TRIGGER creator_codes_no_truncate
  BEFORE TRUNCATE ON creator_codes
  FOR EACH STATEMENT EXECUTE FUNCTION creator_codes_never_deleted();
--> statement-breakpoint
-- The application may only switch which code is primary. Reassigning a code to another creator
-- goes through the reassign_code definer function (M0.14, P13).
REVOKE UPDATE, DELETE ON creator_codes FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (is_primary) ON creator_codes TO sp_app;
