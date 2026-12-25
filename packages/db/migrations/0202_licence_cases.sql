-- Ending the licence of a copy (Game Licence 14; Buyer Terms 18.4 to 18.8), beside the support inbox
-- (0200): we write to its owner first, who has 14 days to put it right or to say that we are wrong, and
-- a founder decides. `licence-cases.ts` in @sp/db says who may do what, and when.

-- What a founder did to a copy. It stays that way whatever becomes of the money of its order: a
-- refund that comes back, or a dispute that we win, gives back what they had, and that was nothing.
ALTER TABLE entitlements
  ADD COLUMN stopped text CHECK (stopped IN ('paused', 'ended')),
  ADD CONSTRAINT entitlements_stopped CHECK (
    stopped IS NULL OR status = 'revoked' OR (stopped = 'paused' AND status = 'suspended')
  );
--> statement-breakpoint
GRANT UPDATE (stopped) ON entitlements TO sp_app;
--> statement-breakpoint

-- We write first here, and what they answer comes into the same conversation.
ALTER TABLE support_threads
  DROP CONSTRAINT support_threads_topic_check,
  ADD CONSTRAINT support_threads_topic_check
    CHECK (topic IN ('not_working', 'refunds', 'activation', 'other', 'licence')),
  DROP CONSTRAINT support_threads_began_check,
  ADD CONSTRAINT support_threads_began_check
    CHECK (began IN ('form', 'assistant', 'email', 'founder'));
--> statement-breakpoint

-- One breach, from the email that names it to how it ended. What it is based on and what they
-- answered stand in its conversation, sealed; the case goes with that.
CREATE TABLE licence_cases (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  entitlement_id uuid NOT NULL REFERENCES entitlements (id),
  -- Its first message is the email that told them.
  thread_id uuid NOT NULL UNIQUE REFERENCES support_threads (id) ON DELETE CASCADE,
  -- The point of clause 14.1.
  breach text NOT NULL CHECK (breach IN ('copies', 'bypass', 'attack', 'fraud', 'repeated')),
  opened_at timestamptz NOT NULL,
  -- Whose decision it was, since somebody else should look at an objection.
  opened_by uuid NOT NULL REFERENCES users (id),
  -- The day in that email, by its beginning in UTC.
  ends_on timestamptz NOT NULL,
  -- When the copy was paused, for the three breaches that do not wait (14.4).
  paused_at timestamptz,
  -- When a founder last did something about it, or looked at it.
  looked_at timestamptz NOT NULL,
  ended_at timestamptz,
  outcome text CHECK (outcome IN ('ended', 'kept', 'given_up', 'gone')),
  CONSTRAINT licence_cases_notice CHECK (ends_on >= opened_at + interval '14 days'),
  CONSTRAINT licence_cases_paused CHECK (
    paused_at IS NULL OR breach IN ('copies', 'attack', 'fraud')
  ),
  CONSTRAINT licence_cases_ended CHECK (
    (ended_at IS NULL) = (outcome IS NULL) AND ended_at >= opened_at
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX licence_cases_one_open ON licence_cases (entitlement_id) WHERE ended_at IS NULL;
--> statement-breakpoint
CREATE INDEX licence_cases_copy ON licence_cases (entitlement_id, opened_at DESC, id DESC);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON licence_cases FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (paused_at, looked_at, ended_at, outcome) ON licence_cases TO sp_app;
--> statement-breakpoint

-- What was decided stays as it was decided. A copy that somebody gets back after all is a change of the
-- copy, on record in the audit log, and not of the case.
CREATE FUNCTION licence_cases_decided_once() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.ended_at IS NOT NULL
      OR (OLD.paused_at IS NOT NULL AND NEW.paused_at IS DISTINCT FROM OLD.paused_at) THEN
    RAISE EXCEPTION 'what was decided about a licence stays as it was' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER licence_cases_decided_once BEFORE UPDATE ON licence_cases
  FOR EACH ROW EXECUTE FUNCTION licence_cases_decided_once();
--> statement-breakpoint

-- A case whose days are over waits for a founder in the queue. As in 0103, this adds to the rule as it
-- stands.
DO $$
DECLARE
  rule text := (
    SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint
    WHERE conname = 'founder_queue_items_kind_check' AND conrelid = 'founder_queue_items'::regclass
  );
BEGIN
  ALTER TABLE founder_queue_items DROP CONSTRAINT founder_queue_items_kind_check;
  EXECUTE format(
    'ALTER TABLE founder_queue_items ADD CONSTRAINT founder_queue_items_kind_check CHECK ((%s) OR kind = ''licence_case'')',
    rule
  );
END
$$;
--> statement-breakpoint

-- As in 0200, and for what a founder decides about a licence: the email is about a message of theirs, and
-- the audit log has their decision, which names that message.
CREATE OR REPLACE FUNCTION messages_support_by_founder() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM support_messages a
      JOIN support_threads t ON t.id = a.thread_id
      JOIN users u ON u.id = t.buyer_user_id
      WHERE a.id = NEW.support_message_id AND a.author = 'founder' AND NEW.recipient = u.email
        AND (EXISTS (
          SELECT 1 FROM founder_queue_items q
          WHERE q.id = a.queue_item_id AND q.kind = 'support' AND q.status = 'resolved'
            AND q.resolution = 'answer' AND q.resolved_by = a.sent_by
            AND q.subject = 'support_thread:' || t.id::text
        ) OR EXISTS (
          SELECT 1 FROM audit_log g JOIN founders f ON f.user_id = a.sent_by
          WHERE g.entity = 'entitlement:' || t.entitlement_id::text AND g.action LIKE 'licence.%'
            AND g.actor = 'founder:' || a.sent_by::text AND g.after ->> 'message' = a.id::text
        ))) THEN
    RAISE EXCEPTION 'an answer goes out only when a founder sends it' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint

-- As in 0200: a conversation goes 24 months after its last message, but not while the licence it is
-- about is still open.
GRANT SELECT ON licence_cases TO sp_definer;
--> statement-breakpoint
GRANT CREATE ON SCHEMA public TO sp_definer;
--> statement-breakpoint
SET LOCAL ROLE sp_definer;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION forget_support(p_before timestamptz, p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  gone integer;
BEGIN
  PERFORM check_period_over('support', p_before);
  DELETE FROM support_threads WHERE id IN (
    SELECT t.id FROM support_threads t
    WHERE t.updated_at < p_before AND NOT EXISTS (
      SELECT FROM licence_cases k WHERE k.thread_id = t.id AND k.ended_at IS NULL)
    ORDER BY t.updated_at, t.id LIMIT p_limit
  );
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone;
END
$$;
--> statement-breakpoint
SET LOCAL ROLE sp_migrator;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA public FROM sp_definer;
