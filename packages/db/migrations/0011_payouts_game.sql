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
  UNIQUE (creator_id, version),
  -- A payout names a profile of its own payee (payouts_profile_of_payee).
  UNIQUE (id, creator_id)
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
  -- A founder approves (7.2 step 2).
  IF NEW.approved_by IS NOT NULL AND NEW.approved_by IS DISTINCT FROM OLD.approved_by
     AND NOT EXISTS (SELECT 1 FROM founders WHERE user_id = NEW.approved_by) THEN
    RAISE EXCEPTION 'only a founder approves a payout batch' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status = 'exported' AND OLD.status <> 'exported'
     AND EXISTS (SELECT 1 FROM payouts WHERE batch_id = NEW.id AND status = 'included') THEN
    RAISE EXCEPTION 'every payout of a batch is exported with it' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'closed' AND OLD.status <> 'closed'
     AND EXISTS (SELECT 1 FROM payouts WHERE batch_id = NEW.id AND status IN ('included', 'exported')) THEN
    RAISE EXCEPTION 'a batch closes once every payout is paid or failed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER payout_batches_forward BEFORE UPDATE ON payout_batches
  FOR EACH ROW EXECUTE FUNCTION payout_batches_forward();
--> statement-breakpoint
-- A batch starts as a draft.
ALTER TABLE payout_batches ADD CONSTRAINT payout_batches_starts_draft CHECK (status <> 'draft' OR approved_by IS NULL);
--> statement-breakpoint
CREATE FUNCTION payout_batches_new() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status <> 'draft' THEN
    RAISE EXCEPTION 'a payout batch starts as a draft' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER payout_batches_new BEFORE INSERT ON payout_batches
  FOR EACH ROW EXECUTE FUNCTION payout_batches_new();
--> statement-breakpoint
REVOKE DELETE ON payout_batches FROM sp_app;
--> statement-breakpoint

-- One transfer to one creator in one batch. Never negative, never a debit (7.1).
CREATE TABLE payouts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  batch_id uuid NOT NULL REFERENCES payout_batches (id),
  creator_id uuid NOT NULL REFERENCES creators (id),
  payout_profile_id uuid NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  status text NOT NULL DEFAULT 'included' CHECK (status IN ('included', 'exported', 'paid', 'failed')),
  bank_reference text CHECK (bank_reference <> ''),
  failure_reason text CHECK (failure_reason <> ''),
  paid_at timestamptz,
  failed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (batch_id, creator_id),
  CONSTRAINT payouts_profile_of_payee FOREIGN KEY (payout_profile_id, creator_id)
    REFERENCES payout_profiles (id, creator_id),
  CHECK ((status = 'paid') = (paid_at IS NOT NULL)),
  CHECK ((status = 'paid') = (bank_reference IS NOT NULL)),
  CHECK ((status = 'failed') = (failed_at IS NOT NULL)),
  CHECK ((status = 'failed') = (failure_reason IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX payouts_creator ON payouts (creator_id);
--> statement-breakpoint
-- A payout joins a draft batch, as 'included', paying a verified, screened, current profile version
-- (7.2 step 1, 7.3, 7.4). Row locks make a concurrent approval or profile change wait.
CREATE FUNCTION payouts_new() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  batch_status text;
  profile record;
BEGIN
  IF NEW.status <> 'included' OR NEW.paid_at IS NOT NULL OR NEW.bank_reference IS NOT NULL
     OR NEW.failed_at IS NOT NULL OR NEW.failure_reason IS NOT NULL THEN
    RAISE EXCEPTION 'a payout starts as included' USING ERRCODE = 'check_violation';
  END IF;
  SELECT status INTO batch_status FROM payout_batches WHERE id = NEW.batch_id FOR SHARE;
  IF batch_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'payouts are added only to a draft batch' USING ERRCODE = 'check_violation';
  END IF;
  SELECT version, verified_at, sanctions_checked_at, needs_update_at INTO profile
  FROM payout_profiles WHERE id = NEW.payout_profile_id FOR SHARE;
  IF profile.verified_at IS NULL OR profile.sanctions_checked_at IS NULL OR profile.needs_update_at IS NOT NULL
     OR profile.version <> (SELECT max(version) FROM payout_profiles WHERE creator_id = NEW.creator_id) THEN
    RAISE EXCEPTION 'a payout uses the payee''s current, verified and screened bank details' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER payouts_new BEFORE INSERT ON payouts
  FOR EACH ROW EXECUTE FUNCTION payouts_new();
--> statement-breakpoint
CREATE FUNCTION payouts_forward() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  batch_status text;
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
  IF NEW.status <> OLD.status THEN
    SELECT status INTO batch_status FROM payout_batches WHERE id = NEW.batch_id FOR SHARE;
    IF NEW.status = 'exported' AND batch_status NOT IN ('approved', 'exported') THEN
      RAISE EXCEPTION 'a payout is exported only from an approved batch' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status IN ('paid', 'failed') AND batch_status <> 'exported' THEN
      RAISE EXCEPTION 'a payout is marked paid or failed only in an exported batch' USING ERRCODE = 'check_violation';
    END IF;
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
DECLARE
  payout_status text;
BEGIN
  SELECT status INTO payout_status FROM payouts WHERE id = NEW.payout_id FOR SHARE;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.payout_id <> OLD.payout_id OR NEW.ledger_entry_id <> OLD.ledger_entry_id
       OR (OLD.released_at IS NOT NULL AND NEW.released_at IS DISTINCT FROM OLD.released_at)
       OR NEW.released_at IS NULL AND OLD.released_at IS NOT NULL THEN
      RAISE EXCEPTION 'a payout item is only ever released, once' USING ERRCODE = 'check_violation';
    END IF;
    -- Only a failed transfer gives its lines back (7.3).
    IF NEW.released_at IS NOT NULL AND OLD.released_at IS NULL AND payout_status IS DISTINCT FROM 'failed' THEN
      RAISE EXCEPTION 'a payout item is released only when its payout failed' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.released_at IS NOT NULL THEN
    RAISE EXCEPTION 'a payout item is added unreleased' USING ERRCODE = 'check_violation';
  END IF;
  IF payout_status IS DISTINCT FROM 'included' OR NOT EXISTS (
    SELECT 1 FROM payouts p JOIN payout_batches b ON b.id = p.batch_id WHERE p.id = NEW.payout_id AND b.status = 'draft'
  ) THEN
    RAISE EXCEPTION 'lines are added only to an included payout in a draft batch' USING ERRCODE = 'check_violation';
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
  state text;
  netted bigint;
BEGIN
  IF TG_TABLE_NAME = 'payouts' THEN
    payout := NEW.id;
  ELSE
    payout := NEW.payout_id;
  END IF;
  SELECT amount_cents, status INTO expected, state FROM payouts WHERE id = payout;
  IF state = 'failed' THEN
    -- A failed transfer releases all of its lines, so each can be paid again (7.3).
    IF EXISTS (SELECT 1 FROM payout_items WHERE payout_id = payout AND released_at IS NULL) THEN
      RAISE EXCEPTION 'failed payout % releases all of its lines together', payout USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM payout_items WHERE payout_id = payout AND released_at IS NOT NULL) THEN
    RAISE EXCEPTION 'payout % has released lines but did not fail', payout USING ERRCODE = 'check_violation';
  END IF;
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
CREATE CONSTRAINT TRIGGER payouts_amount_matches_on_status AFTER UPDATE OF status ON payouts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION payouts_amount_matches();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER payout_items_amount_matches AFTER INSERT OR UPDATE ON payout_items
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION payouts_amount_matches();
--> statement-breakpoint

-- A referral share already paid, or in an exported payout, is reversed by the company
-- (referrer_absorbed), never taken back from the referrer; an unpaid one is reversed on the
-- referrer's own account (plan 5.5 step 2, 12.4, T23, P4). The payout row is locked, so an export
-- or mark-paid running at the same time is seen.
CREATE FUNCTION ledger_referral_reversal_follows_payout() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  payout_status text;
BEGIN
  IF NEW.reverses_entry_id IS NULL
     OR (SELECT line FROM ledger_entries WHERE id = NEW.reverses_entry_id) IS DISTINCT FROM 'referral' THEN
    RETURN NEW;
  END IF;
  SELECT p.status INTO payout_status
  FROM payout_items i JOIN payouts p ON p.id = i.payout_id
  WHERE i.ledger_entry_id = NEW.reverses_entry_id AND i.released_at IS NULL
  FOR SHARE OF p;
  IF payout_status IN ('exported', 'paid') AND NEW.line <> 'referrer_absorbed' THEN
    RAISE EXCEPTION 'this referral share is paid or being paid: the company absorbs its reversal (T23)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF payout_status IS DISTINCT FROM 'exported' AND payout_status IS DISTINCT FROM 'paid'
     AND NEW.line = 'referrer_absorbed' THEN
    RAISE EXCEPTION 'this referral share is not paid: reverse it on the referrer''s account' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER ledger_entries_referral_reversal BEFORE INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_referral_reversal_follows_payout();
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
  CHECK ((approved_by IS NULL) = (approved_at IS NULL)),
  CHECK (approved_at IS NULL OR approved_at <= expires_at)
);
--> statement-breakpoint
-- A user code identifies one pending activation at a time.
CREATE UNIQUE INDEX device_codes_pending_user_code ON device_codes (user_code) WHERE status = 'pending';
--> statement-breakpoint
-- RFC 8628 states only move forward: pending to approved, denied or expired; approved to consumed or
-- expired. A code is approved only before it expires, and what it was issued for never changes.
CREATE FUNCTION device_codes_forward() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF (NEW.user_code, NEW.device_code_hash, NEW.game_id, NEW.install_id, NEW.platform, NEW.device_name,
      NEW.expires_at, NEW.created_at)
     IS DISTINCT FROM
     (OLD.user_code, OLD.device_code_hash, OLD.game_id, OLD.install_id, OLD.platform, OLD.device_name,
      OLD.expires_at, OLD.created_at)
     OR (OLD.approved_by IS NOT NULL AND (NEW.approved_by IS DISTINCT FROM OLD.approved_by
         OR NEW.approved_at IS DISTINCT FROM OLD.approved_at)) THEN
    RAISE EXCEPTION 'a device code keeps what it was issued for and who approved it' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
    (OLD.status = 'pending' AND NEW.status IN ('approved', 'denied', 'expired'))
    OR (OLD.status = 'approved' AND NEW.status IN ('consumed', 'expired'))
  ) THEN
    RAISE EXCEPTION 'a device code cannot go from % to %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'approved' AND OLD.status = 'pending' AND now() >= OLD.expires_at THEN
    RAISE EXCEPTION 'the device code has expired' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER device_codes_forward BEFORE UPDATE ON device_codes
  FOR EACH ROW EXECUTE FUNCTION device_codes_forward();
--> statement-breakpoint
CREATE FUNCTION device_codes_new() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status <> 'pending' THEN
    RAISE EXCEPTION 'a device code starts pending' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER device_codes_new BEFORE INSERT ON device_codes
  FOR EACH ROW EXECUTE FUNCTION device_codes_new();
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
REVOKE UPDATE, DELETE ON licence_tokens FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (revoked_at) ON licence_tokens TO sp_app;
--> statement-breakpoint
-- A token is issued only for an active entitlement, and a revocation is final (6.6, 8.3, 13).
CREATE FUNCTION licence_tokens_check() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL
       OR (SELECT status FROM entitlements WHERE id = NEW.entitlement_id) IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'a licence token is issued only for an active entitlement' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.jti, NEW.kid, NEW.entitlement_id, NEW.install_id, NEW.issued_at, NEW.expires_at)
     IS DISTINCT FROM (OLD.jti, OLD.kid, OLD.entitlement_id, OLD.install_id, OLD.issued_at, OLD.expires_at)
     OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
    RAISE EXCEPTION 'a licence token only gets revoked, once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER licence_tokens_check BEFORE INSERT OR UPDATE ON licence_tokens
  FOR EACH ROW EXECUTE FUNCTION licence_tokens_check();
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
  CHECK (published_at IS NULL OR hash_verified_at IS NOT NULL),
  CHECK (published_at IS NULL OR published_at >= hash_verified_at)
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
  IF NEW.hash_verified_at IS NOT NULL OR NEW.published_at IS NOT NULL THEN
    RAISE EXCEPTION 'a release is added unverified; the worker records its hash check, then it is published'
      USING ERRCODE = 'check_violation';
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
  CHECK (ended_at IS NULL OR ended_at >= started_at),
  -- Finite minutes from 2025 (28,900,000) up to 2100000000, so the union's length never overflows.
  CHECK (isempty(covered) OR (NOT lower_inf(covered) AND NOT upper_inf(covered)
    AND lower(covered) >= 28900000 AND upper(covered) <= 2100000000))
);
--> statement-breakpoint
CREATE INDEX play_sessions_entitlement ON play_sessions (entitlement_id);
--> statement-breakpoint
-- Playtime is refund and dispute evidence (6.6, 6.7): a session only gains minutes and ends once.
REVOKE UPDATE, DELETE ON play_sessions FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (covered, last_seq, ended_at) ON play_sessions TO sp_app;
--> statement-breakpoint
CREATE FUNCTION play_sessions_grow() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT (NEW.covered @> OLD.covered) OR NEW.last_seq < OLD.last_seq
     OR (OLD.ended_at IS NOT NULL AND NEW.ended_at IS DISTINCT FROM OLD.ended_at)
     OR (NEW.session_id, NEW.entitlement_id, NEW.install_id, NEW.version, NEW.platform, NEW.started_at, NEW.created_at)
        IS DISTINCT FROM
        (OLD.session_id, OLD.entitlement_id, OLD.install_id, OLD.version, OLD.platform, OLD.started_at, OLD.created_at) THEN
    RAISE EXCEPTION 'a play session only gains minutes, and ends once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER play_sessions_grow BEFORE UPDATE ON play_sessions
  FOR EACH ROW EXECUTE FUNCTION play_sessions_grow();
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
