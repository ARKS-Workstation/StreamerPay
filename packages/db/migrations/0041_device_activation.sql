-- Activating a game on a device (plan 8.2, 8.3, P11). An approval names the licence it is for and
-- takes one of that licence's device places at once, so the person sees the limit while they can do
-- something about it. RFC 8628's polling pace is kept on the code's own row, where every api process
-- sees it.
ALTER TABLE device_codes
  ADD COLUMN entitlement_id uuid REFERENCES entitlements (id),
  ADD COLUMN last_polled_at timestamptz,
  ADD CONSTRAINT device_codes_licence CHECK ((approved_by IS NULL) = (entitlement_id IS NULL));
--> statement-breakpoint
-- Looked up by what a person typed, whatever became of the code; deleted a day after it expired.
CREATE INDEX device_codes_user_code ON device_codes (user_code);
--> statement-breakpoint
CREATE INDEX device_codes_expires ON device_codes (expires_at);
--> statement-breakpoint
-- As in 0011, and the licence of an approval never changes either.
CREATE OR REPLACE FUNCTION device_codes_forward() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF (NEW.user_code, NEW.device_code_hash, NEW.game_id, NEW.install_id, NEW.platform, NEW.device_name,
      NEW.expires_at, NEW.created_at)
     IS DISTINCT FROM
     (OLD.user_code, OLD.device_code_hash, OLD.game_id, OLD.install_id, OLD.platform, OLD.device_name,
      OLD.expires_at, OLD.created_at)
     OR (OLD.approved_by IS NOT NULL
         AND (NEW.approved_by, NEW.approved_at, NEW.entitlement_id)
             IS DISTINCT FROM (OLD.approved_by, OLD.approved_at, OLD.entitlement_id)) THEN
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

-- A device is an install of a game under one licence, until the player removes it. Nothing has
-- written to this table yet, so the new columns need no default.
ALTER TABLE devices
  ADD COLUMN entitlement_id uuid NOT NULL REFERENCES entitlements (id),
  ADD COLUMN device_name text NOT NULL CHECK (device_name <> '' AND length(device_name) <= 100),
  ADD COLUMN removed_at timestamptz,
  ADD CONSTRAINT devices_removed CHECK (removed_at >= first_seen);
--> statement-breakpoint
CREATE INDEX devices_entitlement ON devices (entitlement_id);
--> statement-breakpoint
-- At most 3 active devices per licence (P11; MAX_ACTIVE_DEVICES in @sp/config, which a test compares
-- with this). Taking a place locks the licence, so two activations at once cannot both take the
-- last one. A device that already has its place keeps it.
CREATE FUNCTION devices_limit() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  licence record;
BEGIN
  IF NEW.removed_at IS NOT NULL
     OR (TG_OP = 'UPDATE' AND OLD.removed_at IS NULL
         AND (NEW.entitlement_id, NEW.user_id, NEW.game_id, NEW.install_id)
             IS NOT DISTINCT FROM (OLD.entitlement_id, OLD.user_id, OLD.game_id, OLD.install_id)) THEN
    RETURN NEW;
  END IF;
  -- Under a stricter level the count below could miss a device that was just added.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'add devices under READ COMMITTED' USING ERRCODE = 'check_violation';
  END IF;
  SELECT user_id, game_id INTO licence FROM entitlements WHERE id = NEW.entitlement_id FOR NO KEY UPDATE;
  IF (licence.user_id, licence.game_id) IS DISTINCT FROM (NEW.user_id, NEW.game_id) THEN
    RAISE EXCEPTION 'a device belongs to the player and the game of its licence' USING ERRCODE = 'check_violation';
  END IF;
  IF (SELECT count(*) FROM devices
      WHERE entitlement_id = NEW.entitlement_id AND removed_at IS NULL AND install_id <> NEW.install_id) >= 3 THEN
    RAISE EXCEPTION 'a licence covers at most 3 active devices'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'devices_limit';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER devices_limit BEFORE INSERT OR UPDATE ON devices
  FOR EACH ROW EXECUTE FUNCTION devices_limit();
