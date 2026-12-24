-- Release tokens (plan 8.4, 3.9; docs/db.md "The game API"). The console takes only a founder's
-- passkey session, and `release-cli` runs in a terminal, where there is none. So a founder makes a
-- token in the console, with a reason, and pastes it into the command. It works for a few hours and
-- for one thing: to list and register releases that the offline release key has signed. It cannot
-- publish.
CREATE TABLE release_tokens (
  -- The first part of the token, so that the row is found without searching for a secret.
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES founders (user_id),
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  last_used_at timestamptz,
  -- The founder ended it, made another one, or was signed out everywhere.
  ended_at timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '1 day')
);
--> statement-breakpoint
-- One at a time for each founder: a new token ends the one before.
CREATE UNIQUE INDEX release_tokens_one_each ON release_tokens (user_id) WHERE ended_at IS NULL;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON release_tokens FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (last_used_at, ended_at) ON release_tokens TO sp_app;
--> statement-breakpoint
-- Only for a live founder, and what ended never works again.
CREATE FUNCTION release_tokens_check() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.ended_at IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM founders f JOIN users u ON u.id = f.user_id
        WHERE f.user_id = NEW.user_id AND u.deleted_at IS NULL) THEN
      RAISE EXCEPTION 'only an owner has a release token' USING ERRCODE = 'restrict_violation';
    END IF;
  ELSIF (NEW.id, NEW.user_id, NEW.token_hash, NEW.created_at, NEW.expires_at)
        IS DISTINCT FROM (OLD.id, OLD.user_id, OLD.token_hash, OLD.created_at, OLD.expires_at)
        OR (OLD.ended_at IS NOT NULL AND NEW.ended_at IS DISTINCT FROM OLD.ended_at) THEN
    RAISE EXCEPTION 'a release token only ends, once' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER release_tokens_check BEFORE INSERT OR UPDATE ON release_tokens
  FOR EACH ROW EXECUTE FUNCTION release_tokens_check();
--> statement-breakpoint
-- Every token has its audit row from the same founder at the same time, by COMMIT, as every change
-- of a switch has (0018).
CREATE FUNCTION release_tokens_audited() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM audit_log a
      WHERE a.action = 'release_token.make' AND a.entity = 'release_token:' || NEW.id::text
        AND a.actor = 'founder:' || NEW.user_id::text AND a.at = NEW.created_at
        AND a.reason IS NOT NULL) THEN
    RAISE EXCEPTION 'release token % made without an audit row', NEW.id USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER release_tokens_audited AFTER INSERT ON release_tokens
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION release_tokens_audited();
