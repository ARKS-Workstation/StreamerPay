-- What people with an account hear by email before it starts (M2.42): a change of the Privacy Policy that
-- matters to them (25.2), for everybody, and that a game moves to another company (Buyer Terms 24.4,
-- Game Licence 15.6), for whoever has that game. Both at least 30 days ahead. New Creator Terms have a table
-- of their own (0069), since they go by who agreed to which version.
CREATE TABLE account_news (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  about text NOT NULL CHECK (about IN ('privacy', 'transfer')),
  -- Of the Privacy Policy, as the text on the site says it.
  version text UNIQUE CHECK (version ~ '^[A-Za-z0-9_.-]{1,50}$'),
  -- The game that moves.
  game_id uuid REFERENCES games (id),
  -- A clearer sentence and the like, of which nobody has to hear (25.2). It is written down all the same:
  -- it says who decided that.
  small_fix boolean NOT NULL DEFAULT false,
  -- From this day, in UTC.
  starts_on date NOT NULL,
  -- What everybody gets, word for word. An empty line starts a paragraph.
  subject text CHECK (subject <> '' AND subject !~ '[\r\n]' AND char_length(subject) <= 200),
  body text CHECK (body <> '' AND char_length(body) <= 20000),
  announced_by uuid NOT NULL REFERENCES users (id),
  announced_at timestamptz NOT NULL,
  CONSTRAINT account_news_about CHECK (
    (about = 'privacy') = (version IS NOT NULL) AND (about = 'transfer') = (game_id IS NOT NULL)
  ),
  CONSTRAINT account_news_words CHECK (
    CASE WHEN small_fix THEN about = 'privacy' AND num_nonnulls(subject, body) = 0
         ELSE num_nonnulls(subject, body) = 2 END
  ),
  -- Whole days between the two, whatever the hour.
  CONSTRAINT account_news_in_time CHECK (
    small_fix OR starts_on - (announced_at AT TIME ZONE 'UTC')::date > 30
  )
);
--> statement-breakpoint
-- Pressed twice, it is one. Another day for the same game is another piece of news.
CREATE UNIQUE INDEX account_news_transfer ON account_news (game_id, starts_on) WHERE game_id IS NOT NULL;
--> statement-breakpoint
-- It is our record of what we said and when.
REVOKE UPDATE, DELETE ON account_news FROM sp_app;
--> statement-breakpoint

-- Who has been told. It goes with the account.
CREATE TABLE account_news_told (
  news_id uuid NOT NULL REFERENCES account_news (id),
  user_id uuid NOT NULL REFERENCES users (id),
  told_at timestamptz NOT NULL,
  PRIMARY KEY (news_id, user_id)
);
--> statement-breakpoint
CREATE INDEX account_news_told_user ON account_news_told (user_id);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON account_news_told FROM sp_app;
--> statement-breakpoint

-- The email that somebody is told in. A creator gets a notice instead, which their dashboard shows too.
ALTER TABLE messages
  ADD COLUMN news_id uuid,
  ADD COLUMN news_user_id uuid,
  ADD CONSTRAINT messages_news FOREIGN KEY (news_id, news_user_id)
    REFERENCES account_news_told (news_id, user_id) ON DELETE CASCADE,
  ADD CONSTRAINT messages_news_kind CHECK (
    (news_id IS NULL) = (news_user_id IS NULL)
    AND (news_id IS NULL OR (
      kind = 'service' AND num_nonnulls(creator_id, lead_id, notify_signup_id, order_id, payout_id,
                                        sign_in_code_id, support_message_id) = 0))
  );
--> statement-breakpoint
CREATE UNIQUE INDEX messages_news ON messages (news_id, news_user_id) WHERE news_id IS NOT NULL;
--> statement-breakpoint
-- A service message names what it is about. As in 0170, this adds to the rule as it stands.
DO $$
DECLARE
  rule text := (
    SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint
    WHERE conname = 'messages_check2' AND conrelid = 'messages'::regclass
  );
BEGIN
  ALTER TABLE messages DROP CONSTRAINT messages_check2;
  EXECUTE format(
    'ALTER TABLE messages ADD CONSTRAINT messages_check2 CHECK ((%s) OR (kind = ''service'' AND news_id IS NOT NULL))',
    rule
  );
END
$$;
--> statement-breakpoint
CREATE FUNCTION messages_news_recipient() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM users WHERE id = NEW.news_user_id AND deleted_at IS NULL AND email = NEW.recipient
  ) THEN
    RAISE EXCEPTION 'news for an account goes to its own address' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER messages_news_recipient BEFORE INSERT OR UPDATE OF news_user_id, recipient ON messages
  FOR EACH ROW WHEN (NEW.news_user_id IS NOT NULL) EXECUTE FUNCTION messages_news_recipient();
--> statement-breakpoint

GRANT SELECT, DELETE ON account_news_told TO sp_definer;
--> statement-breakpoint
-- As sp_definer from here, as in 0101 and 0191.
GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint
-- As in 0191, with what we told them.
CREATE OR REPLACE FUNCTION forget_player(p_user uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  copies uuid[];
  machines uuid[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user AND deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'account % is not deleted', p_user USING ERRCODE = 'check_violation';
  END IF;
  SELECT array_agg(id) INTO copies FROM entitlements
  WHERE user_id = p_user AND (order_id IS NULL OR NOT order_is_open(order_id));
  SELECT array_agg(id) INTO machines FROM devices WHERE entitlement_id = ANY (copies);
  DELETE FROM crash_reports r USING devices d
  WHERE d.id = ANY (machines) AND r.install_id = d.install_id AND r.game_id = d.game_id;
  DELETE FROM refresh_tokens WHERE device_id = ANY (machines);
  DELETE FROM device_codes WHERE entitlement_id = ANY (copies);
  DELETE FROM devices WHERE id = ANY (machines);
  DELETE FROM licence_tokens WHERE entitlement_id = ANY (copies);
  DELETE FROM play_sessions WHERE entitlement_id = ANY (copies);
  DELETE FROM game_events WHERE entitlement_id = ANY (copies);
  DELETE FROM downloads WHERE entitlement_id = ANY (copies);
  DELETE FROM support_threads
  WHERE buyer_user_id = p_user AND (order_id IS NULL OR NOT order_is_open(order_id));
  DELETE FROM account_news_told WHERE user_id = p_user;
  DELETE FROM messages m USING orders o
  WHERE o.id = m.order_id AND o.buyer_user_id = p_user AND NOT order_is_open(o.id)
    AND (m.sent_at IS NOT NULL OR m.cancelled_at IS NOT NULL);
END
$$;
--> statement-breakpoint
SET LOCAL ROLE sp_migrator;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM sp_definer;
