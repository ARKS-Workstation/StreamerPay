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
  queue_item_id uuid UNIQUE REFERENCES founder_queue_items (id) ON DELETE SET NULL,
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
