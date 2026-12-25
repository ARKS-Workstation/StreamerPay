-- Notices about our terms and somebody's account (M1b.32; Creator Terms 26.1 (d), 26.6, 34.6,
-- 34.8). Each goes out as an email and stands on the creator's dashboard, word for word. It is our
-- record of what we told them and when: the application writes one once and then only marks when
-- their dashboard first showed it and when they read it.
CREATE TABLE account_notices (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  creator_id uuid NOT NULL REFERENCES creators (id),
  kind text NOT NULL CHECK (kind IN ('terms', 'hold', 'warning', 'suspension', 'closing')),
  -- What it tells, such as 'terms:1.1.0' or 'hold:<hold event>': a creator is told each thing once.
  key text NOT NULL CHECK (key ~ '^[a-z_]+:[A-Za-z0-9_:.-]+$' AND char_length(key) <= 200),
  subject text NOT NULL CHECK (subject <> '' AND subject !~ '[\r\n]' AND char_length(subject) <= 200),
  -- Plain text; an empty line starts a paragraph.
  body text NOT NULL CHECK (body <> '' AND char_length(body) <= 20000),
  -- The email that carries it. The notice stays when the record of the email goes.
  message_id uuid UNIQUE REFERENCES messages (id) ON DELETE SET NULL,
  shown_at timestamptz,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (creator_id, key),
  CHECK (read_at >= shown_at),
  CHECK (read_at IS NULL OR shown_at IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX account_notices_creator ON account_notices (creator_id, created_at DESC, id DESC);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON account_notices FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (shown_at, read_at) ON account_notices TO sp_app;
--> statement-breakpoint

-- A period may begin on the day their dashboard first showed the notice (34.8), so that day stays.
CREATE FUNCTION account_notices_seen_once() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF (OLD.shown_at IS NOT NULL AND NEW.shown_at IS DISTINCT FROM OLD.shown_at)
      OR (OLD.read_at IS NOT NULL AND NEW.read_at IS DISTINCT FROM OLD.read_at) THEN
    RAISE EXCEPTION 'a notice keeps when it was first shown and read' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER account_notices_seen_once BEFORE UPDATE ON account_notices
  FOR EACH ROW EXECUTE FUNCTION account_notices_seen_once();
