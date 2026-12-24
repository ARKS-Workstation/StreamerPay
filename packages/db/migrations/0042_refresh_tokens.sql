-- Licence and refresh tokens (plan 8.3, P11, T58). A game exchanges its refresh token for the next
-- licence token and the next refresh token. Only a hash of each refresh token is kept, and what
-- became of it, so that a copy someone stole gives itself away.
CREATE TABLE refresh_tokens (
  id uuid PRIMARY KEY,
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  device_id uuid NOT NULL REFERENCES devices (id),
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  -- First used. It still works, for a game that never got the answer...
  used_at timestamptz,
  -- ...until another token of the device is used for the first time. Used after that, it is a copy.
  superseded_at timestamptz,
  -- The device was removed, moved or activated again, or a copy of one of its tokens was used.
  revoked_at timestamptz,
  CHECK (expires_at > issued_at)
);
--> statement-breakpoint
CREATE INDEX refresh_tokens_device ON refresh_tokens (device_id);
--> statement-breakpoint
CREATE INDEX refresh_tokens_expires ON refresh_tokens (expires_at);
--> statement-breakpoint
REVOKE UPDATE ON refresh_tokens FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (used_at, superseded_at, revoked_at) ON refresh_tokens TO sp_app;
--> statement-breakpoint
-- What became of a token is final: one that ended never works again.
CREATE FUNCTION refresh_tokens_forward() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF (NEW.id, NEW.token_hash, NEW.device_id, NEW.issued_at, NEW.expires_at)
     IS DISTINCT FROM (OLD.id, OLD.token_hash, OLD.device_id, OLD.issued_at, OLD.expires_at)
     OR (OLD.used_at IS NOT NULL AND NEW.used_at IS DISTINCT FROM OLD.used_at)
     OR (OLD.superseded_at IS NOT NULL AND NEW.superseded_at IS DISTINCT FROM OLD.superseded_at)
     OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
    RAISE EXCEPTION 'a refresh token is used, superseded and revoked once each' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER refresh_tokens_forward BEFORE UPDATE ON refresh_tokens
  FOR EACH ROW EXECUTE FUNCTION refresh_tokens_forward();
--> statement-breakpoint

-- A device that is removed, or moves to another licence, loses its tokens with it, whichever code
-- did it. An entitlement that ends needs nothing here: its tokens are refused for as long as it is
-- not active, and work again if a failed refund or a won dispute restores it (plan 5.5, 6.7).
CREATE FUNCTION devices_end_tokens() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE refresh_tokens SET revoked_at = now() WHERE device_id = OLD.id AND revoked_at IS NULL;
  UPDATE licence_tokens SET revoked_at = GREATEST(now(), issued_at)
  WHERE entitlement_id = OLD.entitlement_id AND install_id = OLD.install_id AND revoked_at IS NULL;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER devices_end_tokens AFTER UPDATE ON devices
  FOR EACH ROW
  WHEN (OLD.removed_at IS NULL
        AND (NEW.removed_at IS NOT NULL OR NEW.entitlement_id IS DISTINCT FROM OLD.entitlement_id))
  EXECUTE FUNCTION devices_end_tokens();
--> statement-breakpoint

-- As in 0011, and now it holds the licence while it looks: a refund at the same moment either came
-- first, and the token is refused, or waits until the token is there.
CREATE OR REPLACE FUNCTION licence_tokens_check() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL
       OR (SELECT status FROM entitlements WHERE id = NEW.entitlement_id FOR SHARE) IS DISTINCT FROM 'active' THEN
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
