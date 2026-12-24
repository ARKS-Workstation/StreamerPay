-- M1a.31: the notify-me lists (plan 9.5, T36, T57). Nothing has written a sign-up before this, so the
-- table is empty everywhere and the new columns can be required at once.
ALTER TABLE notify_signups
  -- Where its emails go. The normalized form says who is one person, and may be somebody else's
  -- mailbox: outside Gmail, maya+launch@ and maya@ need not reach the same one.
  ADD COLUMN email text NOT NULL CHECK (email = lower(email) AND email LIKE '%_@_%'),
  -- Why it does not count for the streamer (T57); null when it does. It gets its emails either way.
  ADD COLUMN uncounted text CHECK (uncounted IN ('disposable', 'ip_burst')),
  -- The wording of the consent sentence the person saw (NOTIFY_CONSENTS in web).
  ADD COLUMN consent_version smallint NOT NULL CHECK (consent_version >= 1),
  -- An email about a sign-up goes to the sign-up's own address (messages_notify_recipient).
  ADD CONSTRAINT notify_signups_id_email UNIQUE (id, email);
--> statement-breakpoint
-- To find an address's sign-ups when it unsubscribes, or asks to be forgotten.
CREATE INDEX notify_signups_address ON notify_signups (email_normalized);
--> statement-breakpoint
-- A confirmed sign-up also keeps the address it is sent to and the consent it was given with.
CREATE OR REPLACE FUNCTION notify_signups_fixed() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.confirmed_at IS NOT NULL AND (
    NEW.game_id <> OLD.game_id OR NEW.email <> OLD.email OR NEW.email_normalized <> OLD.email_normalized
    OR NEW.creator_code_id IS DISTINCT FROM OLD.creator_code_id
    OR NEW.consent_version <> OLD.consent_version
    OR NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at
  ) THEN
    RAISE EXCEPTION 'a confirmed sign-up keeps its game, address, credit, consent and confirmation' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- The application adds sign-ups, always unconfirmed, and then only confirms or unsubscribes them.
REVOKE INSERT, UPDATE, DELETE ON notify_signups FROM sp_app;
--> statement-breakpoint
GRANT
  INSERT (id, game_id, email, email_normalized, creator_code_id, confirm_token_hash, uncounted,
          consent_version, ip_hmac, ip_key_version, created_at),
  UPDATE (confirmed_at, unsubscribed_at)
ON notify_signups TO sp_app;
--> statement-breakpoint
-- An email about a sign-up: it goes to a viewer, so it is never filed under a streamer (AT-39), and
-- deleting the sign-up takes it along, since it holds the same address.
ALTER TABLE messages
  ADD COLUMN notify_signup_id uuid,
  ADD CONSTRAINT messages_notify_recipient FOREIGN KEY (notify_signup_id, recipient)
    REFERENCES notify_signups (id, email) ON DELETE CASCADE,
  ADD CONSTRAINT messages_notify_signup CHECK (
    notify_signup_id IS NULL
    OR (kind IN ('service', 'launch') AND creator_id IS NULL AND lead_id IS NULL)
  );
--> statement-breakpoint
-- Until now every service message had a streamer; one about a sign-up has the sign-up instead.
ALTER TABLE messages DROP CONSTRAINT messages_check2;
--> statement-breakpoint
ALTER TABLE messages ADD CONSTRAINT messages_check2 CHECK (
  kind IN ('sequence', 'launch') OR creator_id IS NOT NULL
  OR (kind = 'service' AND notify_signup_id IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX messages_notify ON messages (notify_signup_id) WHERE notify_signup_id IS NOT NULL;
--> statement-breakpoint
-- What it is about is part of a sent message's record, as its lead and its streamer are (0025).
CREATE OR REPLACE FUNCTION messages_sent_fixed() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF (OLD.sent_at IS NOT NULL OR OLD.cancelled_at IS NOT NULL) AND (
    NEW.sent_at IS DISTINCT FROM OLD.sent_at OR NEW.recipient <> OLD.recipient OR NEW.kind <> OLD.kind
    OR NEW.creator_id IS DISTINCT FROM OLD.creator_id OR NEW.lead_id IS DISTINCT FROM OLD.lead_id
    OR NEW.notify_signup_id IS DISTINCT FROM OLD.notify_signup_id
    OR NEW.sequence_step IS DISTINCT FROM OLD.sequence_step OR NEW.template_id <> OLD.template_id
    OR NEW.variant_id IS DISTINCT FROM OLD.variant_id OR NEW.idempotency_key <> OLD.idempotency_key
    OR NEW.created_at <> OLD.created_at OR NEW.gate_until IS DISTINCT FROM OLD.gate_until
    OR NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at
    OR NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason
    OR (OLD.provider_id IS NOT NULL AND NEW.provider_id IS DISTINCT FROM OLD.provider_id)
  ) THEN
    RAISE EXCEPTION 'a sent or cancelled message is a record and does not change' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
