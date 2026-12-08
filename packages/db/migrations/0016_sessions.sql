-- Cookie sessions (M0.24a, plan 3.4 Auth). The table came with the people schema (0001); this
-- records how each session was signed in, because the idle and absolute limits depend on it and
-- the ops console accepts only passkey sessions (M0.24b). The table is empty everywhere, so the
-- new column needs no default.
ALTER TABLE sessions
  ADD COLUMN method text NOT NULL CHECK (method IN ('email_code', 'twitch', 'google', 'passkey'));
--> statement-breakpoint
ALTER TABLE sessions
  ADD CONSTRAINT sessions_rotated_from_hash CHECK (rotated_from IS NULL OR rotated_from ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT sessions_rotated_from_other CHECK (rotated_from IS DISTINCT FROM token_hash);
--> statement-breakpoint
-- An UPDATE by the application can record use and revoke, but never move the absolute limit, the
-- owner, the method or the token. (sp_app still inserts sessions at sign-in and deletes ended
-- ones, so these grants guard against application bugs, not against a stolen sp_app login.)
REVOKE UPDATE ON sessions FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (last_seen_at, idle_expires_at, revoked_at) ON sessions TO sp_app;
--> statement-breakpoint
-- A revoked session stays revoked and stops being used.
CREATE FUNCTION sessions_revoked_final() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND (NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
      OR NEW.last_seen_at <> OLD.last_seen_at OR NEW.idle_expires_at <> OLD.idle_expires_at) THEN
    RAISE EXCEPTION 'a revoked session stays revoked' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER sessions_revoked_final BEFORE UPDATE ON sessions
  FOR EACH ROW EXECUTE FUNCTION sessions_revoked_final();
