-- M2.1: a buyer signs in with a 6-digit code from an email (plan 6.1 step 2, 3.10, P5; Buyer Terms
-- 4.2 to 4.9). It works once, for 10 minutes, and five wrong tries end it. The code is nowhere in
-- the database: it comes from the row's ID and the sealing key, which is how the worker writes it
-- in the email, and what is kept is a hash that takes the same key. There are only a million codes,
-- so a plain hash of one is found by trying them all.
CREATE TABLE sign_in_codes (
  -- Made by the application, since the code comes from it.
  id uuid PRIMARY KEY,
  -- Where the code was sent: the account's own address where there is an account, or else the one
  -- that was typed. The normalized form says whose it is, and may be somebody else's mailbox:
  -- outside Gmail, maya+games@ and maya@ need not reach the same one.
  email text NOT NULL CHECK (email = lower(email) AND email LIKE '%_@_%'),
  email_normalized text NOT NULL
    CHECK (email_normalized = lower(email_normalized) AND email_normalized LIKE '%_@_%'),
  code_hash text NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  wrong_tries smallint NOT NULL DEFAULT 0 CHECK (wrong_tries BETWEEN 0 AND 5),
  created_at timestamptz NOT NULL,
  used_at timestamptz,
  -- Its email goes to its own address (messages_sign_in_code_recipient).
  CONSTRAINT sign_in_codes_id_email UNIQUE (id, email)
);
--> statement-breakpoint
-- What the hourly job looks for by age: a code goes within a day (Privacy Policy 8.1).
CREATE INDEX sign_in_codes_created ON sign_in_codes (created_at);
--> statement-breakpoint
REVOKE INSERT, UPDATE, DELETE ON sign_in_codes FROM sp_app;
--> statement-breakpoint
GRANT
  INSERT (id, email, email_normalized, code_hash, created_at),
  UPDATE (wrong_tries, used_at)
ON sign_in_codes TO sp_app;
--> statement-breakpoint
-- A code works once, and no try is given back.
CREATE FUNCTION sign_in_codes_spent() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.used_at IS NOT NULL OR NEW.wrong_tries < OLD.wrong_tries
      OR (NEW.used_at IS NOT NULL AND OLD.wrong_tries >= 5) THEN
    RAISE EXCEPTION 'a sign-in code works once, and five wrong tries end it' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER sign_in_codes_spent BEFORE UPDATE ON sign_in_codes
  FOR EACH ROW EXECUTE FUNCTION sign_in_codes_spent();
--> statement-breakpoint

-- The email with the code. It is about nobody's streamer account, and deleting the code takes it
-- along, since it holds the same address.
ALTER TABLE messages
  ADD COLUMN sign_in_code_id uuid,
  ADD CONSTRAINT messages_sign_in_code_recipient FOREIGN KEY (sign_in_code_id, recipient)
    REFERENCES sign_in_codes (id, email) ON DELETE CASCADE,
  ADD CONSTRAINT messages_sign_in_code CHECK (
    sign_in_code_id IS NULL
    OR (kind = 'service' AND creator_id IS NULL AND lead_id IS NULL AND notify_signup_id IS NULL
        AND order_id IS NULL)
  );
--> statement-breakpoint
CREATE INDEX messages_sign_in_code ON messages (sign_in_code_id) WHERE sign_in_code_id IS NOT NULL;
--> statement-breakpoint
-- A service message names what it is about: a creator, a sign-up, an order, and now a sign-in code. This adds
-- to the rule as it stands instead of writing it out again, since others add to it too.
DO $$
DECLARE
  rule text := (
    SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint
    WHERE conname = 'messages_check2' AND conrelid = 'messages'::regclass
  );
BEGIN
  ALTER TABLE messages DROP CONSTRAINT messages_check2;
  EXECUTE format(
    'ALTER TABLE messages ADD CONSTRAINT messages_check2 CHECK ((%s) OR (kind = ''service'' AND sign_in_code_id IS NOT NULL))',
    rule
  );
END
$$;
--> statement-breakpoint
-- Which code a message carries never changes, sent or not.
CREATE FUNCTION messages_sign_in_code_fixed() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'a message keeps the sign-in code it is about' USING ERRCODE = 'restrict_violation';
END
$$;
--> statement-breakpoint
CREATE TRIGGER messages_sign_in_code_fixed BEFORE UPDATE OF sign_in_code_id ON messages
  FOR EACH ROW WHEN (NEW.sign_in_code_id IS DISTINCT FROM OLD.sign_in_code_id)
  EXECUTE FUNCTION messages_sign_in_code_fixed();
--> statement-breakpoint

-- A code goes within a day (Privacy Policy 8.1), used or not, with its email and what we know of
-- that (0101). The job runs every hour, and after 22 of them one of its runs may still fail. As
-- sp_definer, since the application deletes no email itself.
GRANT SELECT, DELETE ON sign_in_codes TO sp_definer;
--> statement-breakpoint
GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint
CREATE FUNCTION forget_sign_in_codes() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  gone integer;
BEGIN
  DELETE FROM sign_in_codes WHERE created_at < clock_timestamp() - interval '22 hours';
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION forget_sign_in_codes() TO sp_app;
--> statement-breakpoint
SET LOCAL ROLE sp_migrator;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM sp_definer;
