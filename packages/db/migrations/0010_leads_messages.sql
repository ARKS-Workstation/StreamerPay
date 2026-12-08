-- Leads and messages (plan 4.1 Leads and messages, 4.2, 11, T31, T32, T34). btree_gist (0009) backs
-- the one-nudge-per-gap EXCLUDE constraint.

-- People from the Facebook form (11.1). The address is needed to send; the normalized form is what
-- de-duplicates against leads, creators and suppressions.
CREATE TABLE leads (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  email text NOT NULL UNIQUE CHECK (email = lower(email) AND email LIKE '%_@_%'),
  email_normalized text NOT NULL UNIQUE CHECK (email_normalized = lower(email_normalized)),
  name text CHECK (name <> ''),
  -- When they filled in the form; E1 quotes it (11.2).
  form_date date,
  import_batch_id uuid NOT NULL,
  -- A channel URL from the form or an old reply; still verified at sign-up.
  channel_url_hint text CHECK (channel_url_hint ~ '^https://'),
  mx_ok boolean NOT NULL,
  status text NOT NULL DEFAULT 'imported' CHECK (status IN (
    'imported', 'in_sequence', 'engaged', 'signed_up',
    'unsubscribed', 'bounced', 'complained', 'not_a_streamer'
  )),
  -- The creator account the lead became.
  creator_id uuid UNIQUE REFERENCES creators (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'signed_up') = (creator_id IS NOT NULL)),
  -- Sequence emails are tied to the lead's own address (messages_sequence_recipient).
  UNIQUE (id, email)
);
--> statement-breakpoint
CREATE INDEX leads_import_batch ON leads (import_batch_id);
--> statement-breakpoint
-- A lead's address never changes: a re-import of a changed address would restart its sequence.
REVOKE UPDATE ON leads FROM sp_app;
--> statement-breakpoint
GRANT UPDATE (name, form_date, channel_url_hint, mx_ok, status, creator_id) ON leads TO sp_app;
--> statement-breakpoint

-- Addresses never emailed again (3.7, 11). Resend's bounce and complaint webhooks write here at once.
CREATE TABLE suppressions (
  email_normalized text PRIMARY KEY CHECK (email_normalized = lower(email_normalized)),
  reason text NOT NULL CHECK (reason IN ('unsubscribe', 'bounce', 'complaint', 'manual')),
  -- Where it came from: 'resend:<event id>', 'unsubscribe_link', 'reply_filter', 'founder:<user id>'.
  source text NOT NULL CHECK (source <> ''),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- A suppression is never lifted by the application.
REVOKE UPDATE, DELETE ON suppressions FROM sp_app;
--> statement-breakpoint

-- Approved wording per step (T34, P25): at most 3 approved variants per step.
CREATE TABLE message_variants (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  -- E1, E2, E3 or a nudge or service template name.
  step text NOT NULL CHECK (step ~ '^[a-z0-9_]+$'),
  slot smallint NOT NULL CHECK (slot BETWEEN 1 AND 3),
  subject_template text NOT NULL CHECK (subject_template <> ''),
  body_template text NOT NULL CHECK (body_template <> ''),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'retired')),
  approved_by uuid REFERENCES users (id),
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'draft') = (approved_by IS NULL)),
  CHECK ((approved_by IS NULL) = (approved_at IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX message_variants_one_approved_per_slot ON message_variants (step, slot)
  WHERE status = 'approved';
--> statement-breakpoint
-- An approved or retired variant's wording never changes; a new wording is a new draft.
CREATE FUNCTION message_variants_frozen() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  -- Draft, then approved, then retired; a draft may also be retired. Never back.
  IF OLD.status = 'retired' AND NEW.status <> 'retired' THEN
    RAISE EXCEPTION 'a retired variant stays retired' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'approved' AND NEW.status = 'draft' THEN
    RAISE EXCEPTION 'an approved variant cannot go back to draft; write a new draft' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status <> 'draft' AND (NEW.subject_template <> OLD.subject_template
      OR NEW.body_template <> OLD.body_template OR NEW.step <> OLD.step OR NEW.slot <> OLD.slot
      OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at) THEN
    RAISE EXCEPTION 'an approved variant''s wording and approval are fixed; write a new draft'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER message_variants_frozen BEFORE UPDATE ON message_variants
  FOR EACH ROW EXECUTE FUNCTION message_variants_frozen();
--> statement-breakpoint
REVOKE DELETE ON message_variants FROM sp_app;
--> statement-breakpoint

-- T32 nudge_min_gap_days, kept equal to @sp/config by a test.
CREATE FUNCTION nudge_min_gap_days() RETURNS integer
LANGUAGE sql IMMUTABLE
AS $$ SELECT 14 $$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION nudge_min_gap_days() TO sp_app, sp_definer;
--> statement-breakpoint

-- Every email and message sent (or about to be). A sequence email belongs to a lead and goes to its
-- address. creator_id is always the recipient creator: service, recap and nudge messages go to one.
-- A launch email (the notify-me email, 9.5) goes to a viewer and has no creator, so a viewer's
-- address is never filed under a streamer. Any other agent-initiated message to a creator is a
-- nudge (plan 11.4), which the gap below limits.
CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  recipient text NOT NULL CHECK (recipient = lower(recipient) AND recipient LIKE '%_@_%'),
  creator_id uuid REFERENCES creators (id),
  lead_id uuid REFERENCES leads (id),
  kind text NOT NULL CHECK (kind IN ('sequence', 'nudge', 'service', 'recap', 'launch')),
  -- E1 to E3 (T31).
  sequence_step smallint CHECK (sequence_step BETWEEN 1 AND 3),
  template_id text NOT NULL CHECK (template_id ~ '^[a-z0-9_.-]+$'),
  variant_id uuid REFERENCES message_variants (id),
  idempotency_key text NOT NULL UNIQUE CHECK (idempotency_key ~ '^[a-z_]+:[A-Za-z0-9_:.-]+$'),
  sent_at timestamptz,
  -- For a nudge: when the next one may go (T32); set from sent_at by a trigger.
  gate_until timestamptz,
  provider_id text UNIQUE,
  -- A queued nudge cancelled by the streamer's action (T32).
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'sequence') = (sequence_step IS NOT NULL)),
  CHECK (kind <> 'sequence' OR lead_id IS NOT NULL),
  CHECK (kind IN ('sequence', 'launch') OR creator_id IS NOT NULL),
  CHECK (kind <> 'launch' OR creator_id IS NULL),
  -- The provider accepted it, so it was sent.
  CHECK (provider_id IS NULL OR sent_at IS NOT NULL),
  CHECK (cancelled_at IS NULL OR sent_at IS NULL),
  CONSTRAINT messages_sequence_recipient FOREIGN KEY (lead_id, recipient) REFERENCES leads (id, email),
  CHECK ((kind = 'nudge' AND sent_at IS NOT NULL) = (gate_until IS NOT NULL)),
  CHECK (gate_until IS NULL OR gate_until > sent_at),
  -- At most 3 pre-engagement emails per lead (T31).
  UNIQUE (lead_id, sequence_step),
  -- At most 1 nudge per creator per nudge_min_gap_days (T32).
  CONSTRAINT messages_one_nudge_per_gap EXCLUDE USING gist (
    creator_id WITH =, tstzrange(sent_at, gate_until) WITH &&
  ) WHERE (kind = 'nudge' AND sent_at IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX messages_creator ON messages (creator_id, sent_at) WHERE creator_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX messages_lead ON messages (lead_id) WHERE lead_id IS NOT NULL;
--> statement-breakpoint
CREATE FUNCTION messages_nudge_gate() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.kind = 'nudge' AND NEW.sent_at IS NOT NULL THEN
    -- A nudge's send time is recorded when it goes, not backdated: a backdated time would hide it
    -- from the gap.
    IF (TG_OP = 'INSERT' OR OLD.sent_at IS NULL) AND NEW.sent_at < now() - interval '1 hour' THEN
      RAISE EXCEPTION 'a nudge''s send time cannot be in the past' USING ERRCODE = 'check_violation';
    END IF;
    -- In whole hours, so the session time zone (and its daylight-saving changes) cannot shorten it.
    NEW.gate_until := NEW.sent_at + make_interval(hours => 24 * nudge_min_gap_days());
  ELSE
    NEW.gate_until := NULL;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER messages_nudge_gate BEFORE INSERT OR UPDATE ON messages
  FOR EACH ROW EXECUTE FUNCTION messages_nudge_gate();
--> statement-breakpoint
-- A sent message is a record: only its provider ID may still be filled in.
CREATE FUNCTION messages_sent_fixed() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF (OLD.sent_at IS NOT NULL OR OLD.cancelled_at IS NOT NULL) AND (
    NEW.sent_at IS DISTINCT FROM OLD.sent_at OR NEW.recipient <> OLD.recipient OR NEW.kind <> OLD.kind
    OR NEW.creator_id IS DISTINCT FROM OLD.creator_id OR NEW.lead_id IS DISTINCT FROM OLD.lead_id
    OR NEW.sequence_step IS DISTINCT FROM OLD.sequence_step OR NEW.template_id <> OLD.template_id
    OR NEW.variant_id IS DISTINCT FROM OLD.variant_id OR NEW.idempotency_key <> OLD.idempotency_key
    OR NEW.created_at <> OLD.created_at OR NEW.gate_until IS DISTINCT FROM OLD.gate_until
    OR NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at
    OR (OLD.provider_id IS NOT NULL AND NEW.provider_id IS DISTINCT FROM OLD.provider_id)
  ) THEN
    RAISE EXCEPTION 'a sent or cancelled message is a record and does not change' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER messages_sent_fixed BEFORE UPDATE ON messages
  FOR EACH ROW EXECUTE FUNCTION messages_sent_fixed();
--> statement-breakpoint
REVOKE DELETE ON messages FROM sp_app;
--> statement-breakpoint

-- Replies to our emails (11.3). The body is encrypted by the application before it is stored.
CREATE TABLE inbound_replies (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  sender text NOT NULL CHECK (sender = lower(sender)),
  lead_id uuid REFERENCES leads (id),
  creator_id uuid REFERENCES creators (id),
  provider_message_id text NOT NULL UNIQUE,
  -- AES-256-GCM: a 12-byte nonce and a 16-byte tag around at least one byte.
  body_encrypted bytea NOT NULL CHECK (octet_length(body_encrypted) >= 29),
  body_key_version smallint NOT NULL CHECK (body_key_version >= 1),
  -- The classifier's fixed JSON answer, including its confidence (11.3, P23).
  -- Only the fixed fields of the answer, with a one-line summary: never the reply text itself.
  classification jsonb CHECK (classification IS NULL OR (
    jsonb_typeof(classification) = 'object'
    AND classification - ARRAY['category', 'channel_urls', 'question_topics', 'needs_human', 'confidence', 'summary']
        = '{}'::jsonb
    AND coalesce(length(classification ->> 'summary'), 0) <= 200
  )),
  model text,
  -- A founder's correction of the category, used to measure the classifier.
  human_label text CHECK (human_label IN (
    'interested', 'question', 'sent_channel_link', 'not_a_streamer', 'unsubscribe', 'hostile', 'auto_reply', 'other'
  )),
  received_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(lead_id, creator_id) <= 1),
  CHECK ((classification IS NULL) = (model IS NULL))
);
--> statement-breakpoint
REVOKE DELETE ON inbound_replies FROM sp_app;
--> statement-breakpoint

-- The funnel (11.7, P32): one row per stage event per lead or creator. Append-only.
CREATE TABLE funnel_events (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  -- The lead or creator the event is about.
  subject_id uuid NOT NULL,
  event text NOT NULL CHECK (event ~ '^[a-z_]+\.[a-z_]+$'),
  occurred_at timestamptz NOT NULL,
  -- What recorded it: 'csv_import', 'reply_classifier', 'oauth_callback', a job name.
  source text NOT NULL CHECK (source <> ''),
  variant_id uuid REFERENCES message_variants (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX funnel_events_subject ON funnel_events (subject_id, occurred_at);
--> statement-breakpoint
CREATE INDEX funnel_events_event ON funnel_events (event, occurred_at);
--> statement-breakpoint
CREATE TRIGGER funnel_events_append_only BEFORE UPDATE OR DELETE ON funnel_events
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
CREATE TRIGGER funnel_events_no_truncate BEFORE TRUNCATE ON funnel_events
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
REVOKE UPDATE, DELETE ON funnel_events FROM sp_app;
