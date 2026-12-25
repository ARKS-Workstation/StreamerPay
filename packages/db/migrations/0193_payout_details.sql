-- Payout details as a streamer gives them (plan 7.4, P10, T27; Creator Terms 16).
--
-- The end of the account number is sealed by itself: the dashboard shows it ("•••• 4821") without
-- opening the rest, which only the job that writes the bank's file does. `confirm_message_id` is the
-- email whose link made a change count; the first details need none. No foreign key: emails are
-- deleted after a while, and these are sales records.
ALTER TABLE payout_profiles
  ADD COLUMN ending_encrypted bytea NOT NULL CHECK (octet_length(ending_encrypted) >= 29),
  ADD COLUMN confirm_message_id uuid UNIQUE;
--> statement-breakpoint

-- New details that wait for their streamer to open the link in our email (16.6 (b)), one per streamer.
-- They become the next version of the profile, or go after 24 hours; until then the old ones stand, so
-- a change that somebody else asked for changes nothing.
CREATE TABLE payout_detail_changes (
  creator_id uuid PRIMARY KEY REFERENCES creators (id),
  message_id uuid NOT NULL UNIQUE REFERENCES messages (id) ON DELETE CASCADE,
  -- The version that they become, which the sealed parts are bound to.
  version integer NOT NULL CHECK (version >= 2),
  bank_details_encrypted bytea NOT NULL CHECK (octet_length(bank_details_encrypted) >= 29),
  ending_encrypted bytea NOT NULL CHECK (octet_length(ending_encrypted) >= 29),
  key_version smallint NOT NULL CHECK (key_version >= 1),
  account_hmac text NOT NULL CHECK (account_hmac ~ '^[0-9a-f]{64}$'),
  hmac_key_version smallint NOT NULL CHECK (hmac_key_version >= 1),
  payout_name text NOT NULL CHECK (payout_name <> ''),
  country text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
REVOKE UPDATE ON payout_detail_changes FROM sp_app;
--> statement-breakpoint

-- A payee whose name a founder checks against the sanctions lists (16.5). Added to the kinds that
-- there are, whichever those are by now.
DO $$
DECLARE
  kinds text;
BEGIN
  SELECT pg_get_expr(conbin, conrelid) INTO STRICT kinds FROM pg_constraint
  WHERE conname = 'founder_queue_items_kind_check' AND conrelid = 'founder_queue_items'::regclass;
  ALTER TABLE founder_queue_items DROP CONSTRAINT founder_queue_items_kind_check;
  EXECUTE format(
    'ALTER TABLE founder_queue_items ADD CONSTRAINT founder_queue_items_kind_check CHECK ((%s) OR kind = ''payee_check'')',
    kinds
  );
END
$$;
