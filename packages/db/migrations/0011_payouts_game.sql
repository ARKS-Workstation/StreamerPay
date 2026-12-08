-- Payouts and game data (plan 4.1 Payouts and Game, 4.2, 7, 8).

-- Bank details per creator, versioned: a change is a new version (7.4). The account number and the
-- other bank details are stored only encrypted (AES-256-GCM, key outside the database) and as a
-- keyed hash for duplicate and identity checks (plan 4, 12.3).
CREATE TABLE payout_profiles (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  creator_id uuid NOT NULL REFERENCES creators (id),
  version integer NOT NULL CHECK (version >= 1),
  -- AES-256-GCM: a 12-byte nonce and a 16-byte tag around at least one byte.
  bank_details_encrypted bytea NOT NULL CHECK (octet_length(bank_details_encrypted) >= 29),
  key_version smallint NOT NULL CHECK (key_version >= 1),
  account_hmac text NOT NULL CHECK (account_hmac ~ '^[0-9a-f]{64}$'),
  hmac_key_version smallint NOT NULL CHECK (hmac_key_version >= 1),
  -- The legal name the bank pays.
  payout_name text NOT NULL CHECK (payout_name <> ''),
  country text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  sanctions_checked_at timestamptz,
  verified_at timestamptz,
  -- Set when a transfer to it failed (7.3): the dashboard asks the streamer to fix it.
  needs_update_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (creator_id, version)
);
--> statement-breakpoint
CREATE INDEX payout_profiles_account_hmac ON payout_profiles (account_hmac);
--> statement-breakpoint
-- Bank details are never edited in place; only the checks on a version are recorded.
REVOKE UPDATE, DELETE ON payout_profiles FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (sanctions_checked_at, verified_at, needs_update_at) ON payout_profiles TO sp_app;
--> statement-breakpoint

-- The monthly batch (7.2): drafted, approved by a founder, exported as a bank file, closed.
CREATE TABLE payout_batches (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  -- The month it pays, as its first day.
  period date NOT NULL UNIQUE CHECK (extract(day FROM period) = 1),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'exported', 'closed')),
  approved_by uuid REFERENCES users (id),
  approved_at timestamptz,
  -- Only the bank file's hash is kept, never the file (7.2 step 3).
  file_sha256 text CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  exported_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'draft') = (approved_at IS NULL)),
  CHECK ((approved_by IS NULL) = (approved_at IS NULL)),
  CHECK ((status IN ('draft', 'approved')) = (exported_at IS NULL)),
  CHECK ((exported_at IS NULL) = (file_sha256 IS NULL)),
  CHECK ((status = 'closed') = (closed_at IS NOT NULL))
);
--> statement-breakpoint
-- A batch only moves forward.
CREATE FUNCTION payout_batches_forward() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  rank_of jsonb := '{"draft": 0, "approved": 1, "exported": 2, "closed": 3}';
BEGIN
  IF (rank_of ->> NEW.status)::int < (rank_of ->> OLD.status)::int THEN
    RAISE EXCEPTION 'a payout batch only moves forward (% to %)', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status <> 'draft' AND (NEW.period <> OLD.period OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
      OR NEW.approved_at IS DISTINCT FROM OLD.approved_at) THEN
    RAISE EXCEPTION 'an approved batch keeps its period and approval' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.file_sha256 IS NOT NULL AND NEW.file_sha256 IS DISTINCT FROM OLD.file_sha256 THEN
    RAISE EXCEPTION 'an exported batch keeps its file hash' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER payout_batches_forward BEFORE UPDATE ON payout_batches
  FOR EACH ROW EXECUTE FUNCTION payout_batches_forward();
--> statement-breakpoint
REVOKE DELETE ON payout_batches FROM sp_app;
--> statement-breakpoint

-- One transfer to one creator in one batch. Never negative, never a debit (7.1).
CREATE TABLE payouts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  batch_id uuid NOT NULL REFERENCES payout_batches (id),
  creator_id uuid NOT NULL REFERENCES creators (id),
  payout_profile_id uuid NOT NULL REFERENCES payout_profiles (id),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  status text NOT NULL DEFAULT 'included' CHECK (status IN ('included', 'exported', 'paid', 'failed')),
  bank_reference text CHECK (bank_reference <> ''),
  failure_reason text CHECK (failure_reason <> ''),
  paid_at timestamptz,
  failed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (batch_id, creator_id),
  CHECK ((status = 'paid') = (paid_at IS NOT NULL)),
  CHECK ((status = 'paid') = (bank_reference IS NOT NULL)),
  CHECK ((status = 'failed') = (failed_at IS NOT NULL)),
  CHECK ((status = 'failed') = (failure_reason IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX payouts_creator ON payouts (creator_id);
--> statement-breakpoint
CREATE FUNCTION payouts_forward() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.batch_id <> OLD.batch_id OR NEW.creator_id <> OLD.creator_id
     OR NEW.payout_profile_id <> OLD.payout_profile_id OR NEW.amount_cents <> OLD.amount_cents THEN
    RAISE EXCEPTION 'a payout keeps its batch, payee, profile and amount' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
    (OLD.status = 'included' AND NEW.status = 'exported')
    OR (OLD.status = 'exported' AND NEW.status IN ('paid', 'failed'))
  ) THEN
    RAISE EXCEPTION 'a payout goes included, exported, then paid or failed (not % to %)', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER payouts_forward BEFORE UPDATE ON payouts
  FOR EACH ROW EXECUTE FUNCTION payouts_forward();
--> statement-breakpoint
REVOKE DELETE ON payouts FROM sp_app;
--> statement-breakpoint

-- The ledger lines a payout pays. A line sits in at most one payout until that payout is released
-- (failed, 7.3).
CREATE TABLE payout_items (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  payout_id uuid NOT NULL REFERENCES payouts (id),
  ledger_entry_id uuid NOT NULL REFERENCES ledger_entries (id),
  released_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (payout_id, ledger_entry_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX payout_items_one_open_per_line ON payout_items (ledger_entry_id) WHERE released_at IS NULL;
--> statement-breakpoint
-- An item is a line on the payee's own creator account, and only a released item changes.
CREATE FUNCTION payout_items_check() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.payout_id <> OLD.payout_id OR NEW.ledger_entry_id <> OLD.ledger_entry_id
       OR (OLD.released_at IS NOT NULL AND NEW.released_at IS DISTINCT FROM OLD.released_at)
       OR NEW.released_at IS NULL AND OLD.released_at IS NOT NULL THEN
      RAISE EXCEPTION 'a payout item is only ever released, once' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ledger_entries e JOIN payouts p ON p.id = NEW.payout_id
    WHERE e.id = NEW.ledger_entry_id AND e.account_type = 'creator' AND e.account_id = p.creator_id
  ) THEN
    RAISE EXCEPTION 'a payout pays only lines on its payee''s own account' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER payout_items_check BEFORE INSERT OR UPDATE ON payout_items
  FOR EACH ROW EXECUTE FUNCTION payout_items_check();
--> statement-breakpoint
REVOKE DELETE ON payout_items FROM sp_app;
--> statement-breakpoint
-- A payout's amount is the net of its lines, checked when it is written (7.1, T26).
CREATE FUNCTION payouts_amount_matches() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  payout uuid;
  expected bigint;
  netted bigint;
BEGIN
  IF TG_TABLE_NAME = 'payouts' THEN
    payout := NEW.id;
  ELSE
    payout := NEW.payout_id;
  END IF;
  SELECT amount_cents INTO expected FROM payouts WHERE id = payout;
  SELECT coalesce(sum(e.amount_cents), 0) INTO netted
  FROM payout_items i JOIN ledger_entries e ON e.id = i.ledger_entry_id
  WHERE i.payout_id = payout;
  IF netted <> expected THEN
    RAISE EXCEPTION 'payout % is % cents but its lines net to %', payout, expected, netted
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER payouts_amount_matches AFTER INSERT ON payouts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION payouts_amount_matches();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER payout_items_amount_matches AFTER INSERT ON payout_items
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION payouts_amount_matches();
--> statement-breakpoint

-- Device activation (RFC 8628, plan 8.2). The device code is kept only as a hash; the user code is
-- 8 letters from the consonant alphabet RFC 8628 suggests (design Appendix B 6).
CREATE TABLE device_codes (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  user_code text NOT NULL CHECK (user_code ~ '^[BCDFGHJKLMNPQRSTVWXZ]{8}$'),
  device_code_hash text NOT NULL UNIQUE CHECK (device_code_hash ~ '^[0-9a-f]{64}$'),
  game_id uuid NOT NULL REFERENCES games (id),
  install_id uuid NOT NULL,
  platform text NOT NULL CHECK (platform IN ('windows', 'macos')),
  device_name text NOT NULL CHECK (device_name <> '' AND length(device_name) <= 100),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'consumed')),
  expires_at timestamptz NOT NULL,
  approved_by uuid REFERENCES users (id),
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at),
  CHECK ((status IN ('approved', 'consumed')) = (approved_by IS NOT NULL)),
  CHECK ((approved_by IS NULL) = (approved_at IS NULL))
);
--> statement-breakpoint
-- A user code identifies one pending activation at a time.
CREATE UNIQUE INDEX device_codes_pending_user_code ON device_codes (user_code) WHERE status = 'pending';
--> statement-breakpoint

-- One row per install of one game (8.1: a random install ID, no hardware serials).
CREATE TABLE devices (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  install_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users (id),
  game_id uuid NOT NULL REFERENCES games (id),
  platform text NOT NULL CHECK (platform IN ('windows', 'macos')),
  first_seen timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now(),
  UNIQUE (install_id, game_id),
  CHECK (last_seen >= first_seen)
);
--> statement-breakpoint
CREATE INDEX devices_user ON devices (user_id, game_id);
--> statement-breakpoint

-- Licence tokens issued (8.3). The token itself is not stored, only what revocation needs.
CREATE TABLE licence_tokens (
  jti uuid PRIMARY KEY,
  kid text NOT NULL CHECK (kid ~ '^[A-Za-z0-9_.-]{1,64}$'),
  entitlement_id uuid NOT NULL REFERENCES entitlements (id),
  install_id uuid NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK (expires_at > issued_at),
  CHECK (revoked_at IS NULL OR revoked_at >= issued_at)
);
--> statement-breakpoint
CREATE INDEX licence_tokens_entitlement ON licence_tokens (entitlement_id, install_id);
--> statement-breakpoint
REVOKE DELETE ON licence_tokens FROM sp_app;
--> statement-breakpoint

-- Signed releases (8.4). The manifest is kept as the exact signed bytes.
CREATE TABLE releases (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  game_id uuid NOT NULL REFERENCES games (id),
  platform text NOT NULL CHECK (platform IN ('windows', 'macos')),
  channel text NOT NULL CHECK (channel IN ('stable', 'playtest', 'early')),
  version text NOT NULL CHECK (version ~ '^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$'),
  manifest_seq bigint NOT NULL CHECK (manifest_seq >= 1),
  required boolean NOT NULL,
  min_supported text NOT NULL CHECK (min_supported ~ '^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$'),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  -- Set once a worker has read the stored object and matched its hash; needed before publishing.
  hash_verified_at timestamptz,
  object_key text NOT NULL CHECK (object_key <> ''),
  manifest bytea NOT NULL,
  signature bytea NOT NULL,
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9_.-]{1,64}$'),
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (game_id, platform, channel, manifest_seq),
  CHECK (published_at IS NULL OR hash_verified_at IS NOT NULL)
);
--> statement-breakpoint
-- Updates never go backwards: each new manifest has a higher sequence than the latest for its game,
-- platform and channel, and a signed release never changes except its verification and publishing.
CREATE FUNCTION releases_forward() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  latest bigint;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.game_id, NEW.platform, NEW.channel, NEW.version, NEW.manifest_seq, NEW.required, NEW.min_supported,
        NEW.size_bytes, NEW.sha256, NEW.object_key, NEW.manifest, NEW.signature, NEW.key_id)
       IS DISTINCT FROM
       (OLD.game_id, OLD.platform, OLD.channel, OLD.version, OLD.manifest_seq, OLD.required, OLD.min_supported,
        OLD.size_bytes, OLD.sha256, OLD.object_key, OLD.manifest, OLD.signature, OLD.key_id)
       OR (OLD.hash_verified_at IS NOT NULL AND NEW.hash_verified_at IS DISTINCT FROM OLD.hash_verified_at)
       OR (OLD.published_at IS NOT NULL AND NEW.published_at IS DISTINCT FROM OLD.published_at) THEN
      RAISE EXCEPTION 'a signed release does not change; a rollback is a new manifest with a higher sequence'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'add releases under READ COMMITTED' USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'release:' || NEW.game_id::text || ':' || NEW.platform || ':' || NEW.channel, 0));
  SELECT max(manifest_seq) INTO latest FROM releases
  WHERE game_id = NEW.game_id AND platform = NEW.platform AND channel = NEW.channel;
  IF latest IS NOT NULL AND NEW.manifest_seq <= latest THEN
    RAISE EXCEPTION 'manifest_seq % is not above the latest (%) for this game, platform and channel',
      NEW.manifest_seq, latest USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER releases_forward BEFORE INSERT OR UPDATE ON releases
  FOR EACH ROW EXECUTE FUNCTION releases_forward();
--> statement-breakpoint
REVOKE DELETE ON releases FROM sp_app;
--> statement-breakpoint

-- Play sessions (8.5). covered holds the minutes played, as minutes since the Unix epoch, so the
-- licence total is the length of the union of its sessions' minutes.
CREATE TABLE play_sessions (
  session_id uuid PRIMARY KEY,
  entitlement_id uuid NOT NULL REFERENCES entitlements (id),
  install_id uuid NOT NULL,
  version text NOT NULL CHECK (version <> ''),
  platform text NOT NULL CHECK (platform IN ('windows', 'macos')),
  covered int4multirange NOT NULL DEFAULT '{}',
  last_seq integer NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ended_at IS NULL OR ended_at >= started_at)
);
--> statement-breakpoint
CREATE INDEX play_sessions_entitlement ON play_sessions (entitlement_id);
--> statement-breakpoint
REVOKE DELETE ON play_sessions FROM sp_app;
--> statement-breakpoint

-- Chapter and checkpoint events, idempotent by the client's event UUID (8.2). Never changed.
CREATE TABLE game_events (
  event_id uuid PRIMARY KEY,
  entitlement_id uuid NOT NULL REFERENCES entitlements (id),
  type text NOT NULL CHECK (type ~ '^[a-z_]+$'),
  chapter_id text CHECK (chapter_id ~ '^[A-Za-z0-9_.-]{1,64}$'),
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX game_events_entitlement ON game_events (entitlement_id, occurred_at);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON game_events FROM sp_app;
--> statement-breakpoint

-- Crash metadata (8.2); the log itself is uploaded to the crash-logs bucket.
CREATE TABLE crash_reports (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  game_id uuid NOT NULL REFERENCES games (id),
  install_id uuid NOT NULL,
  version text NOT NULL CHECK (version <> ''),
  platform text NOT NULL CHECK (platform IN ('windows', 'macos')),
  signature_hash text NOT NULL CHECK (signature_hash ~ '^[0-9a-f]{64}$'),
  log_object_key text CHECK (log_object_key <> ''),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX crash_reports_signature ON crash_reports (game_id, signature_hash);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON crash_reports FROM sp_app;
