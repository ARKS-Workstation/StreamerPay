-- Founders' passkeys for the ops console (M0.24b, plan 3.4 Auth, 3.9). Only a founder can hold a
-- passkey: every credential, registration link and registration challenge points at the founders
-- list, which only the owners fill (0007). The application can read and record use, never move a
-- passkey to another account or bring back a revoked one.

-- A registered passkey: the public key and what the authenticator reported at registration.
CREATE TABLE passkey_credentials (
  -- WebAuthn credential IDs are 16 to 1023 bytes, stored base64url.
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]+$' AND char_length(id) BETWEEN 22 AND 1364),
  user_id uuid NOT NULL REFERENCES founders (user_id),
  -- The COSE public key.
  public_key bytea NOT NULL CHECK (octet_length(public_key) BETWEEN 16 AND 2048),
  sign_count bigint NOT NULL CHECK (sign_count >= 0),
  transports text[] NOT NULL DEFAULT '{}'
    CHECK (transports <@ ARRAY['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']),
  device_type text NOT NULL CHECK (device_type IN ('singleDevice', 'multiDevice')),
  backed_up boolean NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
--> statement-breakpoint
CREATE INDEX passkey_credentials_user ON passkey_credentials (user_id);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON passkey_credentials FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (sign_count, last_used_at, revoked_at, name) ON passkey_credentials TO sp_app;
--> statement-breakpoint
-- A signature counter only moves forward (a clone shows up as a step back), and a revoked passkey
-- stays revoked.
CREATE FUNCTION passkey_credentials_forward() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.sign_count < OLD.sign_count THEN
    RAISE EXCEPTION 'a passkey signature counter never goes back' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND (NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
      OR NEW.sign_count <> OLD.sign_count OR NEW.last_used_at IS DISTINCT FROM OLD.last_used_at) THEN
    RAISE EXCEPTION 'a revoked passkey stays revoked' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER passkey_credentials_forward BEFORE UPDATE ON passkey_credentials
  FOR EACH ROW EXECUTE FUNCTION passkey_credentials_forward();
--> statement-breakpoint

-- One-time links to register a passkey: an invite (the `console:invite` script, run by an owner
-- with the privileged connection) or a recovery link one owner issues for another (3.9). Only a
-- hash of the link's token is stored.
CREATE TABLE console_registration_links (
  token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  user_id uuid NOT NULL REFERENCES founders (user_id),
  kind text NOT NULL CHECK (kind IN ('invite', 'recovery')),
  -- 'system:console-invite' for an invite; 'founder:<user id>' of the issuing owner for recovery.
  created_by text NOT NULL CHECK (created_by ~ '^(system|founder):.+$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '7 days'),
  CHECK ((kind = 'recovery') = (created_by LIKE 'founder:%')),
  -- A recovery link is always for another owner.
  CHECK (created_by <> 'founder:' || user_id::text)
);
--> statement-breakpoint
CREATE INDEX console_registration_links_user ON console_registration_links (user_id);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON console_registration_links FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (used_at) ON console_registration_links TO sp_app;
--> statement-breakpoint
-- A recovery link's issuer must be a live founder; a used link stays used.
CREATE FUNCTION console_registration_links_check() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind = 'recovery' AND NOT EXISTS (
        SELECT 1 FROM founders f JOIN users u ON u.id = f.user_id
        WHERE 'founder:' || f.user_id::text = NEW.created_by AND u.deleted_at IS NULL) THEN
      RAISE EXCEPTION 'only an owner can issue a recovery link' USING ERRCODE = 'restrict_violation';
    END IF;
  ELSIF OLD.used_at IS NOT NULL AND NEW.used_at IS DISTINCT FROM OLD.used_at THEN
    RAISE EXCEPTION 'a used registration link stays used' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER console_registration_links_check BEFORE INSERT OR UPDATE ON console_registration_links
  FOR EACH ROW EXECUTE FUNCTION console_registration_links_check();
--> statement-breakpoint

-- WebAuthn challenges, each good for one ceremony within a few minutes. A registration challenge
-- names the founder it registers a passkey for, and the link it came through if any.
CREATE TABLE webauthn_challenges (
  challenge text PRIMARY KEY CHECK (challenge ~ '^[A-Za-z0-9_-]{43}$'),
  purpose text NOT NULL CHECK (purpose IN ('registration', 'authentication')),
  user_id uuid REFERENCES founders (user_id),
  link_token_hash text REFERENCES console_registration_links (token_hash),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '15 minutes'),
  CHECK ((purpose = 'registration') = (user_id IS NOT NULL)),
  CHECK (link_token_hash IS NULL OR purpose = 'registration')
);
--> statement-breakpoint
CREATE INDEX webauthn_challenges_expiry ON webauthn_challenges (expires_at);
--> statement-breakpoint
REVOKE UPDATE ON webauthn_challenges FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (used_at) ON webauthn_challenges TO sp_app;
--> statement-breakpoint
CREATE FUNCTION webauthn_challenges_once() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.used_at IS NOT NULL AND NEW.used_at IS DISTINCT FROM OLD.used_at THEN
    RAISE EXCEPTION 'a challenge is used once' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER webauthn_challenges_once BEFORE UPDATE ON webauthn_challenges
  FOR EACH ROW EXECUTE FUNCTION webauthn_challenges_once();
