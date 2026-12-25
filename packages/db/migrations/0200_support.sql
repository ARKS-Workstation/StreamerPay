-- M2.28: buyer support (plan 14.1). A conversation is a thread with a row for each message, so that
-- two people who write at once never lose one, and what somebody wrote is sealed, as a reply to our
-- emails is (0008). `reference` is its short name in the subject of our emails, by which an email that
-- comes back finds it again.
ALTER TABLE support_threads
  DROP COLUMN messages,
  ADD COLUMN reference text NOT NULL UNIQUE CHECK (reference ~ '^[2-9A-HJKMNP-TV-Z]{6}$'),
  ADD COLUMN topic text NOT NULL
    CHECK (topic IN ('not_working', 'refunds', 'activation', 'other')),
  -- On the form, with the assistant, or with an email to us.
  ADD COLUMN began text NOT NULL CHECK (began IN ('form', 'assistant', 'email')),
  -- The copy it is about: a game somebody bought has its order too.
  ADD COLUMN entitlement_id uuid REFERENCES entitlements (id),
  -- When the first message came that no person has answered yet. A thread waits for a founder
  -- (`escalated`) from then until one answers or closes it.
  ADD COLUMN waiting_since timestamptz,
  ADD CONSTRAINT support_threads_waiting CHECK ((status = 'escalated') = (waiting_since IS NOT NULL));
--> statement-breakpoint
CREATE INDEX support_threads_waiting ON support_threads (waiting_since)
  WHERE waiting_since IS NOT NULL;
--> statement-breakpoint
REVOKE INSERT, UPDATE ON support_threads FROM sp_app;
--> statement-breakpoint
GRANT
  INSERT (id, buyer_user_id, order_id, entitlement_id, reference, topic, began, status,
          waiting_since, created_at, updated_at),
  UPDATE (order_id, entitlement_id, topic, answered_by, status, waiting_since, updated_at)
ON support_threads TO sp_app;
--> statement-breakpoint

CREATE TABLE support_messages (
  -- Made by the application, since the words are sealed for it.
  id uuid PRIMARY KEY,
  thread_id uuid NOT NULL REFERENCES support_threads (id) ON DELETE CASCADE,
  author text NOT NULL CHECK (author IN ('buyer', 'assistant', 'founder')),
  body_encrypted bytea NOT NULL CHECK (octet_length(body_encrypted) >= 29),
  body_key_version smallint NOT NULL CHECK (body_key_version >= 1),
  -- The box on the form was ticked: with it a founder may look at the crash logs and the devices of
  -- the copy that the thread is about. Nothing of them is copied here.
  with_details boolean NOT NULL DEFAULT false,
  -- The form's own key for what it sends: sent twice, it is one message.
  form_key uuid UNIQUE,
  -- One that came by email: the source's ID for it, and what was found about its sender.
  provider_message_id text UNIQUE CHECK (provider_message_id <> ''),
  sender_check text CHECK (sender_check IN ('pass', 'fail', 'none')),
  -- A founder's: whose it is, the first name under it, and the item of the queue that it decided.
  sent_by uuid REFERENCES users (id),
  signature text CHECK (signature ~ '^[A-Za-zÀ-ÖØ-öø-ž][A-Za-zÀ-ÖØ-öø-ž .''-]{0,39}$'),
  queue_item_id uuid REFERENCES founder_queue_items (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL,
  CONSTRAINT support_messages_buyer CHECK (
    author = 'buyer' OR (NOT with_details AND num_nonnulls(form_key, provider_message_id) = 0)
  ),
  CONSTRAINT support_messages_by_email CHECK (
    (provider_message_id IS NULL) = (sender_check IS NULL)
  ),
  CONSTRAINT support_messages_founder CHECK (
    CASE WHEN author = 'founder' THEN num_nonnulls(sent_by, signature) = 2
         ELSE num_nonnulls(sent_by, signature, queue_item_id) = 0 END
  )
);
--> statement-breakpoint
CREATE INDEX support_messages_thread ON support_messages (thread_id, created_at, id);
--> statement-breakpoint
CREATE INDEX support_messages_founder ON support_messages (sent_by, created_at DESC)
  WHERE sent_by IS NOT NULL;
--> statement-breakpoint
CREATE INDEX support_messages_item ON support_messages (queue_item_id)
  WHERE queue_item_id IS NOT NULL;
--> statement-breakpoint
-- What was said stays as it was said, and goes with its thread.
REVOKE UPDATE, DELETE ON support_messages FROM sp_app;
--> statement-breakpoint

-- The email that a founder's answer goes out in. It holds the buyer's address, so it goes with the
-- message.
ALTER TABLE messages
  ADD COLUMN support_message_id uuid REFERENCES support_messages (id) ON DELETE CASCADE,
  ADD CONSTRAINT messages_support_message CHECK (
    support_message_id IS NULL
    OR (kind = 'service' AND creator_id IS NULL AND lead_id IS NULL AND notify_signup_id IS NULL
        AND order_id IS NULL AND sign_in_code_id IS NULL)
  );
--> statement-breakpoint
CREATE UNIQUE INDEX messages_support_message ON messages (support_message_id)
  WHERE support_message_id IS NOT NULL;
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
    'ALTER TABLE messages ADD CONSTRAINT messages_check2 CHECK ((%s) OR (kind = ''service'' AND support_message_id IS NOT NULL))',
    rule
  );
END
$$;
--> statement-breakpoint

-- P22 holds here too: no email answers a buyer by itself. By COMMIT it is about a message that a
-- founder wrote, whose item in the queue that same founder decided with "Send answer", and it goes to
-- the address of the account whose thread it is. 0060 has made sure that the decision was a live
-- founder's, and that it is in the audit log.
CREATE FUNCTION messages_support_by_founder() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM support_messages a
      JOIN support_threads t ON t.id = a.thread_id
      JOIN users u ON u.id = t.buyer_user_id
      JOIN founder_queue_items q ON q.id = a.queue_item_id
      WHERE a.id = NEW.support_message_id AND a.author = 'founder'
        AND q.kind = 'support' AND q.status = 'resolved' AND q.resolution = 'answer'
        AND q.resolved_by = a.sent_by AND q.subject = 'support_thread:' || t.id::text
        AND NEW.recipient = u.email) THEN
    RAISE EXCEPTION 'an answer goes out only when a founder sends it' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER messages_support_by_founder
  AFTER INSERT OR UPDATE OF recipient, support_message_id ON messages
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.support_message_id IS NOT NULL)
  EXECUTE FUNCTION messages_support_by_founder();
--> statement-breakpoint

-- An email from the address itself lets our mail through to it again (0067), and one that went into a
-- conversation is as good as any other.
CREATE OR REPLACE FUNCTION suppressions_lifted_on_record() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_setting('is_superuser') = 'on' THEN
    RETURN OLD;
  END IF;
  IF OLD.reason = 'unsubscribe' OR NOT EXISTS (
      SELECT 1 FROM audit_log a
      WHERE a.entity = 'suppression:' || OLD.id::text AND a.action = 'email.unblock'
        AND CASE WHEN a.actor LIKE 'founder:%' THEN a.reason IS NOT NULL
          ELSE OLD.reason <> 'manual' AND (EXISTS (
            SELECT 1 FROM inbound_replies r
            WHERE r.id::text = a.after ->> 'reply' AND r.sender_check = 'pass'
              AND translate(split_part(split_part(r.sender, '@', 1), '+', 1), '.', '')
                = translate(split_part(OLD.email_normalized, '@', 1), '.', '')
              AND CASE split_part(r.sender, '@', 2) WHEN 'googlemail.com' THEN 'gmail.com'
                  ELSE split_part(r.sender, '@', 2) END
                = split_part(OLD.email_normalized, '@', 2)
          ) OR EXISTS (
            -- Only the account's own address gets an email into its conversation.
            SELECT 1 FROM support_messages s
            JOIN support_threads t ON t.id = s.thread_id JOIN users u ON u.id = t.buyer_user_id
            WHERE s.id::text = a.after ->> 'support_message' AND s.sender_check = 'pass'
              AND u.email_normalized = OLD.email_normalized
          )) END
  ) THEN
    RAISE EXCEPTION 'a block is lifted only on record, and an unsubscribe never' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END
$$;
--> statement-breakpoint

-- A conversation goes 24 months after its last message (Privacy Policy 8.6), with the emails our
-- answers went out in. As in 0101: by a function that refuses what is younger, whoever asks.
CREATE OR REPLACE FUNCTION retention_days(p_what text) RETURNS integer
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE p_what
    WHEN 'sightings' THEN 90
    WHEN 'unconfirmedSignups' THEN 30
    WHEN 'launchSignups' THEN 90
    WHEN 'signupNetworks' THEN 90
    WHEN 'leads' THEN 365
    WHEN 'replies' THEN 365
    WHEN 'notices' THEN 90
    WHEN 'queueItems' THEN 730
    WHEN 'accountCases' THEN 730
    WHEN 'closedCounts' THEN 730
    WHEN 'support' THEN 730
  END
$$;
--> statement-breakpoint
CREATE INDEX support_threads_updated ON support_threads (updated_at);
--> statement-breakpoint
REVOKE DELETE ON support_threads FROM sp_app;
--> statement-breakpoint
GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint
CREATE FUNCTION forget_support(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  gone integer;
BEGIN
  PERFORM check_period_over('support', p_before);
  DELETE FROM support_threads WHERE id IN (
    SELECT id FROM support_threads WHERE updated_at < p_before ORDER BY updated_at, id LIMIT p_limit
  );
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION forget_support(timestamptz, integer) TO sp_app;
--> statement-breakpoint
SET LOCAL ROLE sp_migrator;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM sp_definer;
